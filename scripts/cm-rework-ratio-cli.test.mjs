import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {inspectReworkRatio,main,reworkReminderLines} from './cm-rework-ratio.mjs';

const script=fileURLToPath(new URL('./cm-rework-ratio.mjs',import.meta.url));
const NOW=Date.parse('2026-12-15T12:00:00Z'),SECOND=1000,HOUR=3600*SECOND,DAY=24*HOUR;
const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('GIT_')));
const person='Fixture <fixture@example.invalid>';
const SECRET='独特文字-不该出现-9f3a';

function directory(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-rework-cli-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));return root;
}
function repository(t){
  const root=directory(t),env={...cleanEnv,GIT_CONFIG_GLOBAL:os.devNull,GIT_CONFIG_NOSYSTEM:'1'};
  const git=(args,input)=>execFileSync('git',['-C',root,...args],{env,input,encoding:'utf8',stdio:['pipe','pipe','pipe']});
  git(['-c','init.defaultBranch=main','init','-q']);
  return {root,git};
}
function seed({git},commits,ref='refs/heads/main'){
  git(['fast-import','--quiet','--force'],commits.map(({at,title})=>
    `commit ${ref}\nauthor ${person} ${at/SECOND} +0000\ncommitter ${person} ${at/SECOND} +0000\ndata ${Buffer.byteLength(title)}\n${title}\n`).join(''));
}
function weeks([total,rework],[oldTotal,oldRework]){
  const fill=(count,bad,end)=>Array.from({length:count},(_,index)=>(
    {at:end-DAY-(count-index)*60*SECOND,title:`${index<bad?'fix':'feat'}: ${SECRET} ${index}`}));
  return [...fill(oldTotal,oldRework,NOW-7*DAY),...fill(total,rework,NOW)];
}
const seeded=(t,current,previous,ref)=>{const repo=repository(t);seed(repo,weeks(current,previous),ref);return repo.root;};

function run(argv,now=NOW){
  let stdout='',stderr='';
  const code=main(argv,{stdout:{write:text=>{stdout+=text;}},stderr:{write:text=>{stderr+=text;}}},{now});
  return {code,stdout,stderr,lines:stdout.split('\n').slice(0,-1)};
}
const inspect=(project,...rest)=>run(['--project',project,...rest]);

// 与限时无关的用例放宽预算，机器繁忙时不误红；限时本身由带 sleep 的用例按默认 2 秒核对。
const PATIENT=60000;

// 临时改环境变量；本文件的用例逐条执行，互不影响。
function withEnv(changes,action){
  const saved=Object.fromEntries(Object.keys(changes).map(name=>[name,process.env[name]]));
  Object.assign(process.env,changes);
  try{return action();}
  finally{for(const [name,value] of Object.entries(saved)){if(value===undefined)delete process.env[name];else process.env[name]=value;}}
}
const realGit=execFileSync('/bin/sh',['-c','command -v git'],{encoding:'utf8'}).trim();
function withGitStandIn(t,body,action){
  const bin=directory(t);fs.writeFileSync(path.join(bin,'git'),`#!/bin/sh\n${body}\n`,{mode:0o755});
  return withEnv({PATH:`${bin}${path.delimiter}${process.env.PATH}`},action);
}

function snapshot(root){
  const files={};
  for(const entry of fs.readdirSync(root,{recursive:true,withFileTypes:true})){
    const file=path.join(entry.parentPath??entry.path,entry.name);
    files[path.relative(root,file)]=entry.isFile()?fs.readFileSync(file).toString('base64'):'目录';
  }
  return files;
}

test('每种无法判断都写明原因，退出码 0，行数固定',t=>{
  const noMain=repository(t);seed(noMain,weeks([6,6],[5,5]),'refs/heads/work');noMain.git(['symbolic-ref','HEAD','refs/heads/work']);
  const stale=repository(t);seed(stale,weeks([6,6],[5,5]),'refs/heads/work');
  stale.git(['symbolic-ref','HEAD','refs/heads/work']);
  stale.git(['symbolic-ref','refs/remotes/origin/HEAD','refs/remotes/origin/master']);
  const both=repository(t);seed(both,weeks([6,6],[5,5]));seed(both,weeks([6,6],[5,5]),'refs/heads/master');
  const origin=repository(t);seed(origin,weeks([6,6],[5,5]));
  const shallow=path.join(directory(t),'shallow');origin.git(['clone','-q','--depth','1',`file://${origin.root}`,shallow]);
  const dense=repository(t);
  seed(dense,Array.from({length:2001},(_,index)=>({at:NOW-DAY-(2001-index)*SECOND,title:`fix: ${SECRET}`})));
  for(const [reason,project,mainRef,words] of [
    ['not_git_repository',directory(t),null,'不在 Git 仓库里'],
    ['no_commits',repository(t).root,null,'还没有提交'],
    ['main_missing',noMain.root,null,'git remote set-head origin -a'],
    ['main_missing',stale.root,null,'git remote set-head origin -a'],
    ['main_ambiguous',both.root,null,'origin/HEAD'],
    ['shallow_history',shallow,'origin/main','浅克隆'],
    ['history_too_long',dense.root,'main','盖不满 14 天'],
    ['too_few_commits',seeded(t,[4,4],[5,5]),'main','只有 4 次提交']]){
    const {code,stdout,stderr,lines}=inspect(project);
    assert.deepEqual([code,stderr,lines.length],[0,'',mainRef===null?1:2],reason);
    assert.match(lines[0],/^返工比例：无法判断——/);assert.ok(lines[0].includes(words),lines[0]);
    assert.doesNotMatch(stdout,/超过|占比|占 \d/);
    if(mainRef)assert.ok(lines[1].includes(`主线 ${mainRef}，没有联网更新`));
    const report=JSON.parse(inspect(project,'--json').stdout);
    assert.deepEqual([report.status,report.reason,report.mainRef],['unknown',reason,mainRef]);
  }
});

test('近 7 天 5 次就给占比，前 7 天 4 次写明不作比较',t=>{
  const {code,lines}=inspect(seeded(t,[5,1],[4,4]));
  assert.deepEqual([code,lines.length],[0,3]);
  assert.equal(lines[0],'返工比例：近 7 天主线 5 次提交里有 1 次是修复或撤回，占 20%，没有超过上限 50%。');
  assert.equal(lines[1],'前 7 天只有 4 次提交，不作比较。');
});

test('上限按严格大于比较，--limit 生效，结果都是退出码 0',t=>{
  for(const [rework,extra,expected] of [[5,[],'within'],[6,[],'over'],[6,['--limit','60'],'within'],[7,['--limit','60'],'over'],
    [10,['--limit','100'],'within'],[1,['--limit','1'],'over']]){
    const project=seeded(t,[10,rework],[5,1]),json=inspect(project,'--json',...extra),text=inspect(project,...extra);
    assert.deepEqual([json.code,text.code,JSON.parse(json.stdout).status],[0,0,expected]);
    assert.ok(text.lines[0].includes(expected==='over'?'，超过上限 ':'，没有超过上限 '),text.lines[0]);
  }
});

test('参数错误退出码 2，不输出结果',t=>{
  const project=directory(t),file=path.join(project,'file');fs.writeFileSync(file,'');
  for(const argv of [[],['--project'],['--project',path.join(project,'没有')],['--project',file],['--project',project,'--other'],
    ...['0','101','50.5','abc','-1','1e2',''].map(value=>['--project',project,'--limit',value]),['--project',project,'--limit']]){
    const {code,stdout,stderr}=run(argv);
    assert.deepEqual([code,stdout],[2,''],argv.join(' '));assert.match(stderr,/^错误: .+\n用法: /);
  }
  assert.equal(run(['--help']).code,0);
});

test('实际超过而显示值等于上限时，命令和提醒都写略高于',t=>{
  const project=seeded(t,[1001,501],[0,0]);
  const {lines}=inspect(project);
  assert.ok(lines[0].endsWith('1001 次提交里有 501 次是修复或撤回，占比略高于上限 50%。'),lines[0]);
  const [line]=reworkReminderLines({state:'run_done'},{surface:'batch',operation:'advance',project,now:NOW,budgetMs:PATIENT});
  assert.equal(line,'返工比例提醒（请转告用户）：近 7 天主线 1001 次提交里有 501 次是修复或撤回，占比略高于上限 50%；前 7 天只有 0 次提交，不作比较。');
});

test('仓库损坏、裸仓库和 Git 出错都是退出码 1，不说成别的原因',t=>{
  const broken=change=>{const root=seeded(t,[6,6],[5,5]);change(root);return root;};
  const ref=text=>root=>fs.writeFileSync(path.join(root,'.git/refs/heads/main'),text);
  const bare=directory(t);execFileSync('git',['init','-q','--bare',bare],{env:cleanEnv});
  const check=({code,stdout,stderr})=>{
    assert.deepEqual([code,stdout],[1,'']);assert.match(stderr,/^返工比例：读取 Git 失败或超时，没有得出结果/);
    assert.doesNotMatch(stderr,/不在 Git 仓库里|还没有提交|无法判断/);
  };
  for(const root of [broken(ref(`${'1'.repeat(40)}\n`)),broken(ref('')),broken(ref('乱码\n')),
    broken(root=>fs.writeFileSync(path.join(root,'.git/config'),'[broken')),bare])check(inspect(root));
  // 空分支本身没问题，但别的分支引用损坏时分不清是不是真的没有提交。
  check(inspect(broken(root=>{ref('')(root);fs.writeFileSync(path.join(root,'.git/HEAD'),'ref: refs/heads/new\n');})));
  const healthy=seeded(t,[6,6],[5,5]);
  check(withGitStandIn(t,'echo "fatal: boom" >&2; exit 128',()=>inspect(healthy)));
  check(withEnv({PATH:directory(t)},()=>inspect(healthy)));
});

test('当前在别的分支时，主线引用损坏算读取失败，不改用别的分支',t=>{
  // 当前分支 work 始终完好；changes 是要改写的引用文件。
  const project=(changes,branches=['refs/heads/main'])=>{
    const repo=repository(t);
    for(const ref of ['refs/heads/work',...branches])seed(repo,weeks([6,6],[5,5]),ref);
    repo.git(['symbolic-ref','HEAD','refs/heads/work']);
    for(const [ref,text] of Object.entries(changes)){
      const file=path.join(repo.root,'.git',ref);fs.mkdirSync(path.dirname(file),{recursive:true});fs.writeFileSync(file,text);
    }
    return repo.root;
  };
  const missing=`${'1'.repeat(40)}\n`,remote='refs/remotes/origin/main',pointer={'refs/remotes/origin/HEAD':`ref: ${remote}\n`};
  const other='refs/remotes/upstream/main',otherPointer={'refs/remotes/upstream/HEAD':`ref: ${other}\n`};
  for(const [root,ref] of [
    ...['','乱码\n',missing].map(text=>[project({'refs/heads/main':text}),'refs/heads/main']),
    // 本地 main 完好，但不能悄悄拿它顶替损坏的 origin/main。
    ...['','乱码\n',missing].map(text=>[project({[remote]:text}),remote]),
    ...['',missing].map(text=>[project({...pointer,[remote]:text}),remote]),
    // 没有 origin/HEAD 时，主线由唯一的其他远端 HEAD 决定。
    ...['',missing].map(text=>[project({...otherPointer,[other]:text}),other]),
    [project({'refs/remotes/origin/HEAD':'ref: refs/remotes/origin/develop\n','refs/remotes/origin/develop':''},[remote]),'refs/remotes/origin/develop'],
    // 两个远端都有 HEAD、其中一个主线损坏时，不能悄悄选另一个。
    [project({...otherPointer,'refs/remotes/fork/HEAD':'ref: refs/remotes/fork/main\n','refs/remotes/fork/main':''},[other]),'refs/remotes/fork/main'],
    [project({'refs/remotes/origin/HEAD':''},[remote]),'refs/remotes/origin/HEAD'],
    [project({'refs/heads/master':''},[]),'refs/heads/master']]){
    const {code,stdout,stderr}=inspect(root);
    assert.deepEqual([code,stdout,stderr],[1,'',`返工比例：读取 Git 失败或超时，没有得出结果（${ref}）。\n`]);
  }
  // 指向的分支已不存在不是损坏，仍按找不到主线给出更新命令。
  for(const root of [project(pointer),project({...pointer,[other]:''})]){
    const {code,stdout}=inspect(root);
    assert.equal(code,0);assert.match(stdout,/找不到主线分支.*git remote set-head origin -a/);
  }
  // 不影响这次选择的引用损坏时照常统计。
  for(const [root,name] of [[project({'refs/heads/old':''}),'main'],[project(otherPointer),'main'],[project(otherPointer,[other]),'upstream/main'],[project({...pointer,[other]:''},[remote]),'origin/main'],
    [project({'refs/heads/main':''},['refs/heads/main',remote]),'origin/main'],
    [project({...pointer,'refs/remotes/origin/master':''},[remote]),'origin/main']]){
    const {code,stdout}=inspect(root,'--json');
    assert.deepEqual([code,JSON.parse(stdout).mainRef,JSON.parse(stdout).current.total],[0,name,6]);
  }
});

test('替换引用和日志编码设置不影响计数',t=>{
  const repo=repository(t);
  seed(repo,Array.from({length:6},(_,index)=>({at:NOW-DAY-(6-index)*60*SECOND,title:'修复：偏好丢失'})));
  repo.git(['config','i18n.logOutputEncoding','GBK']);
  const count=()=>{const {total,rework}=JSON.parse(inspect(repo.root,'--json').stdout).current;return [total,rework];};
  assert.deepEqual(count(),[6,6]);
  seed(repo,weeks([9,0],[0,0]),'refs/heads/other');
  repo.git(['replace','main','other']);
  assert.deepEqual(count(),[6,6]);
});

test('可选读取超时不会被当成没有这个引用',t=>{
  const project=seeded(t,[6,6],[5,5]);
  const standIn=`case "$*" in *refs/remotes/origin/HEAD*) exec sleep 30;; esac\nexec '${realGit}' "$@"`;
  const started=performance.now();
  withGitStandIn(t,standIn,()=>assert.throws(()=>inspectReworkRatio({project,now:NOW,budgetMs:1500}),{code:'rework_git_unavailable',detail:'ETIMEDOUT'}));
  assert.ok(performance.now()-started<5000);
});

test('继承的 GIT_DIR 指向别的仓库时，统计的仍是 --project',t=>{
  const other=seeded(t,[9,9],[5,5]),project=seeded(t,[6,1],[5,1]);
  const {stdout}=withEnv({GIT_DIR:path.join(other,'.git'),GIT_WORK_TREE:other},()=>inspect(project,'--json'));
  const {total,rework}=JSON.parse(stdout).current;
  assert.deepEqual([total,rework],[6,1]);
});

test('只读：仓库逐字节不变，只执行读取类子命令，不输出提交标题',t=>{
  const repo=repository(t);seed(repo,weeks([10,6],[8,2]));repo.git(['reset','-q','--hard']);
  fs.writeFileSync(path.join(repo.root,'draft.txt'),'未提交的内容');repo.git(['add','draft.txt']);
  const log=path.join(directory(t),'calls'),before=snapshot(repo.root);
  const outputs=withGitStandIn(t,`printf '%s\\n' "$*" >> '${log}'\nexec '${realGit}' "$@"`,
    ()=>[inspect(repo.root),inspect(repo.root,'--json')]);
  assert.deepEqual(snapshot(repo.root),before);
  for(const {code,stdout,stderr} of outputs){assert.equal(code,0);assert.ok(!`${stdout}${stderr}`.includes(SECRET));}
  assert.ok(outputs[0].stdout.includes('本机记录的主线 main，没有联网更新'));
  const commands=new Set(fs.readFileSync(log,'utf8').trim().split('\n').map(line=>{
    const words=line.split(' ').slice(line.split(' ').indexOf('-C')+2);
    return words[0]==='-c'?words[2]:words[0];
  }));
  assert.deepEqual([...commands].sort(),['for-each-ref','log','merge-base','rev-list','rev-parse','symbolic-ref']);
});

test('收尾提醒：每个入口只在自己的收尾条件下出一行',t=>{
  const project=seeded(t,[52,28],[42,22]);
  const remind=(surface,result,operation='advance')=>reworkReminderLines(result,{surface,operation,project,now:NOW,budgetMs:PATIENT});
  const expected=['返工比例提醒（请转告用户）：近 7 天主线 52 次提交里有 28 次是修复或撤回，占 53.8%，超过上限 50%；前 7 天占 52.4%（42 次里 22 次），上升 1.4 个百分点。'];
  const next={workflow:'cm-ai',state:'fixture_completed',pendingAction:'start_next_task'};
  const finished=[['cm-ai',next],['cm-ai',{workflow:'cm-ai',state:'run_done'}],['batch',{batchComplete:true}],['batch',{state:'run_done'}],
    ['cm-fix',{stage:'completed',completionEligible:true}]];
  for(const [surface,result] of finished){
    assert.deepEqual(remind(surface,result),expected);
    assert.deepEqual(remind(surface,result,'status'),[]);
    for(const outcome of ['rejected','denied'])assert.deepEqual(remind(surface,{...result,outcome}),[]);
  }
  for(const [surface,result] of [['cm-ai',{...next,pendingAction:'resume'}],['cm-ai',{...next,workflow:'cm-fix'}],['cm-ai',{state:'run_done'}],
    ['batch',next],['batch',{batchComplete:false}],['cm-fix',{stage:'completed',completionEligible:false}],['cm-fix',{stage:'review',completionEligible:true}],
    ['cm-ai',null],['batch',[]],['其他',next]])assert.deepEqual(remind(surface,result),[],JSON.stringify([surface,result]));
});

test('收尾提醒：没超过、算不出或读不到时不出声',t=>{
  const remind=(project,budgetMs=PATIENT)=>reworkReminderLines({state:'run_done'},{surface:'batch',operation:'advance',project,now:NOW,budgetMs});
  assert.deepEqual(remind(seeded(t,[10,5],[5,1])),[]);
  assert.deepEqual(remind(seeded(t,[4,4],[5,5])),[]);
  assert.deepEqual(remind(directory(t)),[]);
  assert.deepEqual(remind(undefined),[]);
  const over=seeded(t,[10,6],[5,1]);assert.equal(remind(over).length,1);
  assert.deepEqual(withEnv({PATH:directory(t)},()=>remind(over)),[]);
  const started=performance.now();
  assert.deepEqual(withGitStandIn(t,'trap "" TERM\nexec sleep 30',()=>reworkReminderLines({state:'run_done'},{surface:'batch',operation:'advance',project:over,now:NOW})),[]);
  const elapsed=performance.now()-started;assert.ok(elapsed>=1900&&elapsed<4000,`${elapsed}`);
});

test('没到收尾时不启动 Git',t=>{
  const log=path.join(directory(t),'calls'),project=seeded(t,[10,6],[5,1]);
  withGitStandIn(t,`echo x >> '${log}'\nexec '${realGit}' "$@"`,()=>{
    reworkReminderLines({state:'run_done'},{surface:'batch',operation:'status',project,now:NOW});
    reworkReminderLines({state:'reviewing'},{surface:'batch',operation:'advance',project,now:NOW});
  });
  assert.equal(fs.existsSync(log),false);
});

test('真实进程入口：输出与退出码，经软链接启动也生效',t=>{
  const plain=directory(t),link=path.join(directory(t),'link.mjs');fs.symlinkSync(script,link);
  for(const file of [script,link]){
    const result=spawnSync(process.execPath,[file,'--project',plain],{encoding:'utf8',env:cleanEnv});
    assert.deepEqual([result.status,result.stdout,result.stderr],[0,'返工比例：无法判断——目录不在 Git 仓库里。\n','']);
  }
  assert.equal(spawnSync(process.execPath,[script],{encoding:'utf8',env:cleanEnv}).status,2);
});
