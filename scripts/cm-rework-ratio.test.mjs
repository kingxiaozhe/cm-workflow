import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {classifyCommit,inspectReworkRatio,reworkRatioLines} from './cm-rework-ratio.mjs';

const NOW=Date.parse('2026-12-15T12:00:00Z'),SECOND=1000,HOUR=3600*SECOND,DAY=24*HOUR;
const cleanEnv=Object.fromEntries(Object.entries(process.env).filter(([name])=>!name.startsWith('GIT_')));
const person='Fixture <fixture@example.invalid>';

function repository(t){
  const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-rework-ratio-')));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const env={...cleanEnv,GIT_CONFIG_GLOBAL:os.devNull,GIT_CONFIG_NOSYSTEM:'1',GIT_AUTHOR_NAME:'Fixture',
    GIT_AUTHOR_EMAIL:'fixture@example.invalid',GIT_COMMITTER_NAME:'Fixture',GIT_COMMITTER_EMAIL:'fixture@example.invalid'};
  const git=(args,options={})=>execFileSync('git',['-C',root,...args],{env:{...env,...options.env},input:options.input,encoding:'utf8',stdio:['pipe','pipe','pipe']});
  git(['-c','init.defaultBranch=main','init','-q']);
  return {root,git};
}

// 按给出的顺序写进同一条分支，每项 {at: 毫秒, title}。
function seed({git},commits,ref='refs/heads/main'){
  git(['fast-import','--quiet','--force'],{input:commits.map(({at,title})=>{
    const seconds=at/SECOND;assert.ok(Number.isInteger(seconds));
    return `commit ${ref}\nauthor ${person} ${seconds} +0000\ncommitter ${person} ${seconds} +0000\ndata ${Buffer.byteLength(title)}\n${title}\n`;
  }).join('')});
}

// 每段 [总数, 返工数]，时间落在该段中间，互不相同。
function weeks(current,previous){
  const fill=([total,rework],end)=>Array.from({length:total},(_,index)=>(
    {at:end-DAY-index*HOUR,title:index<rework?`fix: 第 ${index} 处`:`feat: 第 ${index} 项`}));
  return [...fill(previous,NOW-7*DAY),...fill(current,NOW)].sort((a,b)=>a.at-b.at);
}

function inspect(t,commits,options={}){
  const repo=repository(t);seed(repo,commits,options.ref);
  return inspectReworkRatio({project:repo.root,now:NOW,...options.input});
}

test('两组数字的次数、占比和升降都算对',t=>{
  const first=inspect(t,weeks([10,6],[8,2]));
  assert.deepEqual(first,{version:1,status:'over',reason:null,limit:50,minCommits:5,mainRef:'main',
    current:{from:'2026-12-08T12:00:00.000Z',to:'2026-12-15T12:00:00.000Z',total:10,rework:6,percent:60},
    previous:{from:'2026-12-01T12:00:00.000Z',to:'2026-12-08T12:00:00.000Z',total:8,rework:2,percent:25},changePoints:35});
  assert.deepEqual(reworkRatioLines(first),[
    '返工比例：近 7 天主线 10 次提交里有 6 次是修复或撤回，占 60%，超过上限 50%。',
    '前 7 天：8 次里 2 次，占 25%；这一周上升 35 个百分点。',
    '统计的是本机记录的主线 main，没有联网更新；只按提交标题的写法估算，不等于真正的返工。']);
  const second=inspect(t,weeks([52,28],[42,22]));
  assert.deepEqual([second.current.percent,second.previous.percent,second.changePoints],[53.8,52.4,1.4]);
  assert.deepEqual(reworkRatioLines(second).slice(0,2),[
    '返工比例：近 7 天主线 52 次提交里有 28 次是修复或撤回，占 53.8%，超过上限 50%。',
    '前 7 天：42 次里 22 次，占 52.4%；这一周上升 1.4 个百分点。']);
});

test('下降和持平各有自己的说法',t=>{
  const down=inspect(t,weeks([10,2],[9,6]));
  assert.equal(down.status,'within');assert.equal(down.changePoints,-46.7);
  assert.deepEqual(reworkRatioLines(down).slice(0,2),[
    '返工比例：近 7 天主线 10 次提交里有 2 次是修复或撤回，占 20%，没有超过上限 50%。',
    '前 7 天：9 次里 6 次，占 66.7%；这一周下降 46.7 个百分点。']);
  const flat=inspect(t,weeks([10,3],[20,6]));
  assert.equal(flat.changePoints,0);
  assert.equal(reworkRatioLines(flat)[1],'前 7 天：20 次里 6 次，占 30%；这一周持平。');
});

test('正好等于上限不算超过，多一次才算',t=>{
  assert.equal(inspect(t,weeks([10,5],[8,2])).status,'within');
  assert.equal(inspect(t,weeks([10,6],[8,2])).status,'over');
  assert.equal(inspect(t,weeks([10,6],[8,2]),{input:{limit:60}}).status,'within');
});

test('时间段不含起点、含终点，晚于现在的不计',t=>{
  const moments=[
    [NOW-14*DAY-SECOND,'none'],[NOW-14*DAY,'none'],[NOW-14*DAY+SECOND,'previous'],
    [NOW-7*DAY-SECOND,'previous'],[NOW-7*DAY,'previous'],[NOW-7*DAY+SECOND,'current'],
    [NOW-SECOND,'current'],[NOW,'current'],[NOW+SECOND,'none']];
  // 每次只把一个时刻的提交写成返工，看它落进哪一段。
  for(const [marked,expected] of moments){
    const report=inspect(t,moments.map(([at])=>({at,title:at===marked?'fix: 标记':'feat: 其他'})));
    assert.deepEqual([report.previous.total,report.current.total],[3,3]);
    assert.deepEqual([report.previous.rework,report.current.rework],
      [Number(expected==='previous'),Number(expected==='current')],new Date(marked).toISOString());
  }
});

test('提交时间不单调时，更早提交下面的新提交也会数到',t=>{
  const report=inspect(t,[...weeks([6,3],[5,1]),{at:NOW-40*DAY,title:'feat: 变基后时间更早'}]);
  assert.deepEqual([report.current.total,report.current.rework,report.previous.total],[6,3,5]);
});

test('合并提交只算一次，被合并分支里的提交不重复计数',t=>{
  const repo=repository(t);seed(repo,weeks([5,1],[5,1]));
  repo.git(['reset','-q','--hard']);repo.git(['checkout','-q','-b','fix/login']);
  const at=offset=>({env:{GIT_AUTHOR_DATE:`${(NOW-offset)/SECOND} +0000`,GIT_COMMITTER_DATE:`${(NOW-offset)/SECOND} +0000`}});
  for(const index of [3,2,1])repo.git(['commit','-q','--allow-empty','-m',`fix: 分支里第 ${index} 次`],at(index*HOUR));
  repo.git(['checkout','-q','main']);
  repo.git(['merge','-q','--no-ff','-m',"Merge branch 'fix/login'",'fix/login'],at(SECOND));
  const report=inspectReworkRatio({project:repo.root,now:NOW});
  assert.deepEqual([report.current.total,report.current.rework],[6,2]);
});

test('主线取远端记录，与当前分支和所在子目录无关',t=>{
  const repo=repository(t);
  seed(repo,weeks([10,6],[8,2]),'refs/remotes/origin/main');
  seed(repo,weeks([5,0],[5,0]),'refs/heads/work');
  repo.git(['symbolic-ref','HEAD','refs/heads/work']);
  const child=path.join(repo.root,'mobile');fs.mkdirSync(child);
  const report=inspectReworkRatio({project:child,now:NOW});
  assert.deepEqual([report.mainRef,report.current.total,report.current.rework],['origin/main',10,6]);
});

const HITS=[
  ['① fix','fix(cm-ai): 修复恢复失败','fix 登录'],
  ['② hotfix','hotfix: 登录白屏','hotfixes: 汇总'],
  ['③ bugfix','bugfix!: 金额算错','bugfix金额: 算错'],
  ['④ 修复','修复：重启后偏好丢失','修复登录：白屏'],
  ['⑤ Git 撤回','Revert "feat: 新首页"','Reapply "feat: 新首页"'],
  ['⑥ revert','revert(home): 撤回新首页','reverts: 汇总'],
  ['⑦ GitHub 合并','Merge pull request #12 from someone/fix/login','Merge pull request #1 from a/feature/fix'],
  ['⑧ 本地合并',"Merge branch 'hotfix/pay' into main","Merge branch 'feature/hotfix/pay'"],
  ['⑨ 远端合并',"Merge remote-tracking branch 'origin/bugfix/tz'","Merge remote-tracking branch 'origin/feature/tz'"],
];

test('九种写法逐条命中，相近写法不命中',()=>{
  for(const [name,hit,miss] of HITS){
    assert.equal(classifyCommit(hit),'rework',`${name} 应计为返工`);
    assert.equal(classifyCommit(miss),'normal',`${name} 的相近写法应算普通提交`);
  }
});

test('换冒号和大小写后结果不变',()=>{
  const swap=title=>title.replace(/[:：]/,mark=>mark===':'?'：':':');
  for(const [name,hit,miss] of HITS)for(const change of [swap,title=>title.toUpperCase(),title=>title.toLowerCase()]){
    assert.equal(classifyCommit(change(hit)),'rework',`${name}: ${change(hit)}`);
    assert.equal(classifyCommit(change(miss)),'normal',`${name}: ${change(miss)}`);
  }
});

test('四种英文开头和四种分支前缀都认，括号与叹号可有可无',()=>{
  for(const word of ['fix','hotfix','bugfix','revert'])for(const middle of ['','(a)','!','(a)!'])
    assert.equal(classifyCommit(`${word}${middle}: 内容`),'rework');
  for(const branch of ['fix/a','hotfix/a','bugfix/a','revert-12-a'])for(const title of [
    `Merge pull request #3 from someone/${branch}`,`Merge branch '${branch}'`,`Merge remote-tracking branch 'origin/${branch}'`])
    assert.equal(classifyCommit(title),'rework',title);
  for(const title of ['fix (a): 括号前有空格','fix(a)(b): 两段括号','fix!!: 两个叹号',' fix: 开头有空格',
    "Merge remote-tracking branch 'upstream/fix/a'","Merge remote-tracking branch 'fix/a'",'Merge pull request #3 from fix/login'])
    assert.equal(classifyCommit(title),'normal',title);
});

test('清单外的写法计入总数，不计入返工',t=>{
  const outside=['fix 登录','v0.21.6: 修复安装','Reapply "feat: 新首页"','security: 补校验','fixture: 加样例','Merge pull request #1 from a/feature/fix'];
  const before=inspect(t,weeks([10,4],[5,0]));
  const after=inspect(t,[...weeks([10,4],[5,0]),...outside.map((title,index)=>({at:NOW-HOUR+index*SECOND,title}))]);
  assert.deepEqual([after.current.total-before.current.total,after.current.rework-before.current.rework],[6,0]);
});

const unknownFrom=(project,reason)=>{
  const report=inspectReworkRatio({project,now:NOW});
  assert.deepEqual([report.status,report.reason,report.changePoints],['unknown',reason,null]);
  return report;
};

test('没解析出主线的四种情况返回原因，说明只有一行',t=>{
  const plain=fs.mkdtempSync(path.join(os.tmpdir(),'cm-rework-plain-'));
  t.after(()=>fs.rmSync(plain,{recursive:true,force:true}));
  const empty=repository(t);
  const elsewhere=repository(t);seed(elsewhere,weeks([6,3],[5,1]),'refs/heads/work');
  elsewhere.git(['symbolic-ref','HEAD','refs/heads/work']);
  const both=repository(t);
  seed(both,weeks([6,3],[5,1]));seed(both,weeks([6,3],[5,1]),'refs/heads/master');
  for(const [project,reason,line] of [
    [plain,'not_git_repository','目录不在 Git 仓库里'],
    [empty.root,'no_commits','当前分支还没有提交'],
    [elsewhere.root,'main_missing','找不到主线分支；主线改过名时，可以运行 git remote set-head origin -a 更新指向'],
    [both.root,'main_ambiguous','主线有多个候选；可以设置 origin/HEAD 指明是哪一个']]){
    const report=unknownFrom(project,reason);
    assert.deepEqual([report.mainRef,report.current,report.previous],[null,null,null]);
    assert.deepEqual(reworkRatioLines(report),[`返工比例：无法判断——${line}。`]);
  }
});

test('浅克隆、提交太多、提交太少保留主线名称，说明有两行',t=>{
  const origin=repository(t);seed(origin,weeks([10,6],[8,2]));
  const shallow=path.join(origin.root,'shallow');
  origin.git(['clone','-q','--depth','1',`file://${origin.root}`,shallow]);
  const dense=repository(t);
  seed(dense,Array.from({length:2001},(_,index)=>({at:NOW-DAY-(2001-index)*SECOND,title:'feat: 密集'})));
  const few=repository(t);seed(few,weeks([4,4],[8,2]));
  for(const [project,reason,mainRef,line] of [
    [shallow,'shallow_history','origin/main','这个仓库是浅克隆，历史不全'],
    [dense.root,'history_too_long','main','最近 2000 次主线提交还盖不满 14 天，提交太多，数不全'],
    [few.root,'too_few_commits','main','近 7 天主线只有 4 次提交，少于 5 次']]){
    const report=unknownFrom(project,reason);assert.equal(report.mainRef,mainRef);
    const lines=reworkRatioLines(report);
    assert.equal(lines.length,2);assert.equal(lines[0],`返工比例：无法判断——${line}。`);assert.match(lines[1],new RegExp(`主线 ${mainRef}，`));
  }
});

test('2001 次里最早一次早于 14 天时照常统计',t=>{
  const report=inspect(t,[{at:NOW-20*DAY,title:'feat: 很早'},
    ...Array.from({length:2000},(_,index)=>({at:NOW-DAY-(2000-index)*SECOND,title:'feat: 密集'}))]);
  assert.deepEqual([report.status,report.current.total],['within',2000]);
});

test('前 7 天太少时不作比较',t=>{
  const report=inspect(t,weeks([5,1],[4,4]));
  assert.deepEqual([report.previous.percent,report.changePoints],[null,null]);
  assert.equal(reworkRatioLines(report)[1],'前 7 天只有 4 次提交，不作比较。');
});

test('实际超过而显示值等于上限时写略高于',t=>{
  const commits=Array.from({length:1001},(_,index)=>({at:NOW-DAY-(1001-index)*SECOND,title:index<501?'fix: 修':'feat: 加'}));
  const report=inspect(t,commits);
  assert.deepEqual([report.status,report.current.percent],['over',50]);
  assert.equal(reworkRatioLines(report)[0],'返工比例：近 7 天主线 1001 次提交里有 501 次是修复或撤回，占比略高于上限 50%。');
});

test('读取失败抛错，不说成没有提交或不在仓库',t=>{
  const damaged=(change)=>{const repo=repository(t);seed(repo,weeks([6,3],[5,1]));change(repo);return repo.root;};
  const ref=text=>({root})=>fs.writeFileSync(path.join(root,'.git/refs/heads/main'),text);
  for(const project of [damaged(ref(`${'1'.repeat(40)}\n`)),damaged(ref('')),damaged(ref('乱码\n')),
    damaged(({root})=>fs.writeFileSync(path.join(root,'.git/config'),'[broken'))])
    assert.throws(()=>inspectReworkRatio({project,now:NOW}),{code:'rework_git_unavailable'});
  assert.throws(()=>inspectReworkRatio({project:damaged(()=>{}),now:NOW,budgetMs:0}),{code:'rework_git_unavailable'});
});
