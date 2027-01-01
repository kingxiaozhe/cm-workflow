import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {
  hook,main,enable,refresh,install,foreignHintHooks,statusText,loadRules,stripCode,hookCommand,hasHintHook,
  localPath,logFile,installDir,claudeSettingsPath,codexHooksPath,defaultRulesPath,
  MAX_PROMPT,ADOPT_WINDOW,LOG_LIMIT,SCRIPT_NAME,RULES_NAME,patternMatches,typed,readJson,loadAuthorCheck,
} from './cm-skill-hints.mjs';
import {SKILLS} from './cm-matt-skills.mjs';

const NOW=Date.parse('2026-10-24T08:00:00Z');

function fixture(t,{rules,local,authorSkills=[],authorNames=['grill-me','handoff']}={}){
  const home=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'cm-skill-hints-')));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const env={HOME:home,CLAUDE_HOME:path.join(home,'.claude'),CODEX_HOME:path.join(home,'.codex'),
    CM_WORKFLOW_HOME:path.join(home,'.cm-workflow'),CM_WORKFLOW_LOG_HOME:path.join(home,'.cm-workflow','logs')};
  const rulesFile=path.join(home,'rules.json');
  fs.writeFileSync(rulesFile,JSON.stringify(rules??{version:1,rules:[
    {id:'grill-plan',skill:'grill-me',author:true,keywords:['设计一个方案','Grill Me'],reason:'先问透',
      fallback:{skill:'cm-challenge',reason:'先挑战'}},
    {id:'long-session',skill:'handoff',author:true,keywords:['会话太长'],reason:'写交接'},
    {id:'fix-bug',skill:'cm-fix',keywords:['修这个 bug'],reason:'先复现'},
    {id:'test',skill:'cm-test',keywords:['补单测'],patterns:['覆盖率\\s*\\d+'],reason:'补测试'},
  ]}));
  if(local!==undefined){
    fs.mkdirSync(env.CM_WORKFLOW_HOME,{recursive:true});
    fs.writeFileSync(localPath(env),typeof local==='string'?local:JSON.stringify(local));
  }
  // Pinned "author versions" for the test: exact SKILL.md + LICENSE bytes, checked by hash.
  const sha=text=>crypto.createHash('sha256').update(text).digest('hex');
  const authorOptions={license:sha('MIT'),skills:authorNames.map(name=>({name,files:{'SKILL.md':sha(`author ${name}`)}}))};
  // The real checker, fed the test's pinned list instead of the upstream one.
  const loadAuthor=async()=>({...(await loadAuthorCheck()),skills:authorOptions.skills,license:authorOptions.license});
  for(const [root,name,content=`author ${name}`] of authorSkills){
    const dir=path.join(home,root,name);
    fs.mkdirSync(dir,{recursive:true});
    fs.writeFileSync(path.join(dir,'SKILL.md'),content);
    fs.writeFileSync(path.join(dir,'LICENSE'),'MIT');
  }
  const send=async(prompt,{host='claude',session='s1',extraEnv={},now=NOW}={})=>{
    const out=await hook({prompt,session_id:session},{env:{...env,...extraEnv},host,rulesFile,now,loadAuthor});
    return out?JSON.parse(out).systemMessage:'';
  };
  const log=()=>{try{return fs.readFileSync(logFile(env),'utf8').split('\n').filter(Boolean).map(line=>JSON.parse(line));}catch{return [];}};
  return {home,env,rulesFile,send,log,authorOptions};
}

test('a keyword hint names the skill in the host\'s own syntax',async t=>{
  const f=fixture(t,{authorSkills:[['.claude/skills','grill-me'],['.agents/skills','grill-me']]});
  assert.match(await f.send('帮我设计一个方案'),/可以试 \/grill-me——先问透/);
  assert.match(await f.send('帮我设计一个方案',{host:'codex',session:'s2'}),/可以试 \$grill-me——先问透/);
});

test('matching ignores case and supports optional regex patterns',async t=>{
  const f=fixture(t,{authorSkills:[['.claude/skills','grill-me']]});
  assert.match(await f.send('please GRILL ME on this'),/grill-me/);
  assert.match(await f.send('覆盖率 40 太低',{session:'s2'}),/cm-test/);
  assert.equal(await f.send('覆盖率很低',{session:'s3'}),'');
});

test('a missing author skill falls back to its CM counterpart, or is dropped',async t=>{
  const f=fixture(t);
  const text=await f.send('帮我设计一个方案，会话太长了');
  assert.match(text,/\/cm-challenge——先挑战/);
  assert.doesNotMatch(text,/grill-me|handoff/);
});

test('an author skill installed only for the other host does not count',async t=>{
  const f=fixture(t,{authorSkills:[['.agents/skills','grill-me']]});
  assert.match(await f.send('设计一个方案'),/cm-challenge/);
});

test('at most two hints per message, user rules first',async t=>{
  const f=fixture(t,{local:{rules:[{skill:'my-skill',keywords:['bug'],reason:'自己的'}]}});
  const text=await f.send('设计一个方案，修这个 bug，再补单测');
  assert.deepEqual(text.split('\n'),['💡 技能提醒：可以试 /my-skill——自己的','💡 技能提醒：可以试 /cm-challenge——先挑战']);
});

test('the same skill is hinted once per session, again in a new session',async t=>{
  const f=fixture(t);
  assert.match(await f.send('修这个 bug'),/cm-fix/);
  assert.equal(await f.send('再修这个 bug'),'');
  assert.match(await f.send('修这个 bug',{session:'other'}),/cm-fix/);
});

test('no hint when the user already typed or named the skill',async t=>{
  const f=fixture(t);
  assert.equal(await f.send('/cm-fix 修这个 bug'),'');
  assert.equal(await f.send('用 cm-fix 修这个 bug',{session:'s2'}),'');
});

test('long messages and fenced code never trigger',async t=>{
  const f=fixture(t);
  assert.equal(await f.send('修这个 bug'+'x'.repeat(MAX_PROMPT)),'');
  assert.equal(await f.send('看日志：\n```\n修这个 bug\n```\n怎么回事',{session:'s2'}),'');
  assert.equal(stripCode('a```x```b```y'),'a b ');
});

test('CM_SKILL_HINTS=off and enabled:false both silence the hook',async t=>{
  const f=fixture(t);
  assert.equal(await f.send('修这个 bug',{extraEnv:{CM_SKILL_HINTS:'off'}}),'');
  const g=fixture(t,{local:{enabled:false}});
  assert.equal(await g.send('修这个 bug'),'');
});

test('disable switches off a CM rule by id; a broken local file pauses hints altogether',async t=>{
  const f=fixture(t,{local:{disable:['fix-bug']}});
  assert.equal(await f.send('修这个 bug'),'');
  assert.match(await f.send('补单测'),/cm-test/);
  const g=fixture(t,{local:'{oops'});
  assert.equal(await g.send('修这个 bug'),'');
  const loaded=loadRules({env:g.env,rulesFile:g.rulesFile});
  assert.equal(loaded.enabled,false);
  assert.equal(loaded.localError,'parse');
});

test('invalid user rules are skipped, not fatal',async t=>{
  const f=fixture(t,{local:{rules:[{skill:'bad name',keywords:['bug']},{skill:'ok',keywords:[]},{skill:'re',patterns:['(']},
    {skill:'good',keywords:['修这个']}]}});
  assert.match(await f.send('修这个 bug'),/可以试 \/good——/);
});

test('the log keeps rule, skill, host and time, never the message',async t=>{
  const f=fixture(t);
  await f.send('修这个 bug，密码是 hunter2');
  const [entry]=f.log();
  assert.deepEqual(entry,{t:'2026-10-24T08:00:00.000Z',event:'hint',host:'claude',rule:'fix-bug',skill:'cm-fix'});
  assert.doesNotMatch(fs.readFileSync(logFile(f.env),'utf8'),/hunter2|修这个/);
});

test('typing the hinted skill within the window is logged as adopted',async t=>{
  const f=fixture(t);
  await f.send('修这个 bug');
  await f.send('好的');
  await f.send('/cm-fix 开始');
  assert.deepEqual(f.log().map(entry=>entry.event),['hint','adopted']);
});

test('typing it after the window is not adopted',async t=>{
  const f=fixture(t);
  await f.send('修这个 bug');
  for(let i=0;i<ADOPT_WINDOW;i++)await f.send(`第 ${i} 条`);
  await f.send('/cm-fix 开始');
  assert.deepEqual(f.log().map(entry=>entry.event),['hint']);
});

test('the log drops its older half once over the size limit',async t=>{
  const f=fixture(t);
  fs.mkdirSync(path.dirname(logFile(f.env)),{recursive:true});
  const line=JSON.stringify({t:'old',pad:'x'.repeat(200)})+'\n';
  fs.writeFileSync(logFile(f.env),line.repeat(Math.ceil(LOG_LIMIT/line.length)+10));
  const before=fs.readFileSync(logFile(f.env),'utf8').split('\n').filter(Boolean).length;
  await f.send('修这个 bug');
  const after=f.log();
  assert.ok(after.length<=Math.floor(before/2)+1);
  assert.equal(after.at(-1).rule,'fix-bug');
});

test('main hook stays quiet on bad input and exits 0',async t=>{
  const f=fixture(t);
  let out='';
  assert.equal(await main(['hook','--host','claude'],{env:f.env,readInput:()=>'not json',write:text=>{out+=text;}}),0);
  assert.equal(out,'');
  assert.equal(await main(['hook','--host','claude'],{env:f.env,readInput:()=>{throw new Error('closed');},write:text=>{out+=text;}}),0);
  assert.equal(out,'');
});

test('main hook prints the UserPromptSubmit JSON shape with the shipped table',async t=>{
  const f=fixture(t);
  let out='';
  await main(['hook','--host','codex'],{env:f.env,readInput:()=>JSON.stringify({prompt:'帮我修这个 bug',session_id:'x'}),write:text=>{out+=text;}});
  const parsed=JSON.parse(out);
  // Shown to the user only: nothing is added to the model's context.
  assert.deepEqual(Object.keys(parsed),['systemMessage']);
  assert.match(parsed.systemMessage,/^💡 技能提醒：可以试 \$cm-fix——/);
});

test('the shipped table loads cleanly and every rule resolves to a CM skill or a fallback',async ()=>{
  const table=JSON.parse(fs.readFileSync(defaultRulesPath(),'utf8'));
  const loaded=loadRules({env:{HOME:'/nonexistent',CM_WORKFLOW_HOME:'/nonexistent/.cm'}});
  assert.equal(loaded.cmCount,table.rules.length);
  assert.ok(table.rules.length>=10&&table.rules.length<=20);
  assert.equal(new Set(table.rules.map(rule=>rule.id)).size,table.rules.length);
  const skills=new Set(fs.readdirSync(path.join(path.dirname(defaultRulesPath()),'..','skills')));
  for(const rule of table.rules){
    if(rule.author)continue;
    assert.ok(skills.has(rule.skill),`${rule.id} 指向不存在的 CM 技能 ${rule.skill}`);
  }
  for(const rule of table.rules.filter(rule=>rule.fallback))assert.ok(skills.has(rule.fallback.skill));
  // A message naming the skill is never hinted, so such a keyword could never fire.
  // Anchored patterns scan the message once, which keeps the shared regex budget.
  for(const rule of table.rules)for(const source of rule.patterns??[])assert.ok(source.startsWith('^'),`${rule.id} 有未锚定的正则`);
  for(const rule of table.rules)for(const word of rule.keywords)assert.ok(!word.toLowerCase().includes(rule.skill),`${rule.id} 的关键词「${word}」含技能名，永远不会触发`);
  // Installed-or-not is decided by the pinned fingerprint, so an author rule must name a pinned skill.
  const pinned=new Set(SKILLS.map(skill=>skill.name));
  for(const rule of table.rules.filter(rule=>rule.author))assert.ok(pinned.has(rule.skill),`${rule.id} 的 ${rule.skill} 不在固定清单里`);
});

// The shipped table against real phrasings (from the 2026-10-24 trial of the author
// skills) and everyday chatter. Every prompt gets its own session.
const SHIPPED_AUTHORS=['grill-me','grill-with-docs','handoff','wayfinder','improve-codebase-architecture','prototype'];
function shipped(t,{installed=true,authorSkills}={}){
  const f=fixture(t,{rules:JSON.parse(fs.readFileSync(defaultRulesPath(),'utf8')),authorNames:SHIPPED_AUTHORS,
    authorSkills:authorSkills??(installed?SHIPPED_AUTHORS.map(name=>['.claude/skills',name]):[])});
  let n=0;
  // Hinted or started (no TypeSafe key here, so invoke rules go by their keywords).
  return {...f,hints:async prompt=>[...(await f.send(prompt,{session:`p${n++}`})).matchAll(/(?:可以试|已让模型用|要不要用) \/([\w.:-]+)/g)].map(m=>m[1])};
}
const PHRASES=[
  ['我想给这个记账工具加一个预算提醒功能，但还没想清楚，你逼问我几轮把方案理清。','grill-me','cm-challenge'],
  ['帮我压力测试一下这个方案：每天凌晨跑定时任务汇总消费，超预算就推送手机通知。','grill-me','cm-challenge'],
  ['Grill me on this plan before I start','grill-me','cm-challenge'],
  ['在这个仓库里加多币种，逼问我把技术方案理清','grill-with-docs','cm-challenge'],
  ['帮我定一下技术方案，存储用 SQLite 还是 JSON','grill-with-docs','cm-challenge'],
  ['help me think this through for the codebase','grill-with-docs','cm-challenge'],
  // One module's interface is codebase-design (model-invocable), not the whole-codebase report.
  ['src/storage 下面拆了五个小文件，接口太碎了。帮我想想怎么设计一个更深的模块接口。',null,null],
  ['代码太乱了，不知道从哪重构','improve-codebase-architecture','cm-refactor'],
  ['the architecture is a mess, where to start refactoring?','improve-codebase-architecture','cm-refactor'],
  ['我拿不准预算状态机对不对，做个能点着玩的原型让我看看。','prototype',null],
  ['预算页面该长什么样我没想法，给我做几版差别很大的界面对比看看。','prototype',null],
  ['mock up a few versions of the budget page','prototype',null],
  ['做个预算页面的可点击原型，数据先用 Object.create(null) 模拟。','prototype',null],
  ['做几版界面对比看看，文案里要讲清楚 JavaScript 原型继承。','prototype',null],
  ['不要讲原型链，给我做个预算页面原型。','prototype',null],
  ['上下文快用完了，写个交接吧','handoff',null],
  ['写个交接，下个会话接着做','handoff',null],
  ['这个会话快满了，写个交接。','handoff',null],
  ["we're running out of context, let's continue in a new session",'handoff',null],
  ['这个改造一个会话做不完，拆成几个会话推进','wayfinder','cm-prd'],
  ['this is too big for one session','wayfinder','cm-prd'],
];
const CHATTER=['今天天气怎么样','把这行改成中文','帮我看看这个报错是什么意思','提交一下代码','这个函数是做什么的',
  'JS 的原型链怎么理解','用 jmeter 给登录接口做压力测试','这个方案我已经想清楚了，直接写吧','右键的上下文菜单点不开','帮我把按钮颜色改成蓝色',
  '帮我写个压力测试方案','做个原型链的例子','我明天要和同事交接，帮我写一份交接文档。',
  '用 JavaScript 做个原型继承的例子。','帮我写同事离职交接文档，需要补充项目上下文。','修好右键上下文菜单后，写一份给同事的交接文档。',
  '帮我写同事离职交接文档，附上项目上下文快照。','交接文档里的项目上下文要怎么整理？','做一个用完就扔的原型对象，演示原型继承。','做一个原型对象，演示 Object.create 怎么继承属性。',
  '用 JMeter 压力测试一下这个方案的登录接口，记录吞吐量和 P99。','这个方案上线前要压力测试一下并发','what is the weather today','rename this variable'];

test('shipped table: real phrasings hint the author skill when it is installed',async t=>{
  const f=shipped(t);
  for(const [prompt,skill] of PHRASES)assert.deepEqual(await f.hints(prompt),skill?[skill]:[],prompt);
});

test('shipped table: without the author skill it falls back to the CM counterpart, or stays quiet',async t=>{
  const f=shipped(t,{installed:false});
  for(const [prompt,,fallback] of PHRASES)assert.deepEqual(await f.hints(prompt),fallback?[fallback]:[],prompt);
});

test('shipped table: everyday chatter never triggers',async t=>{
  const f=shipped(t);
  for(const prompt of CHATTER)assert.deepEqual(await f.hints(prompt),[],prompt);
});

test('shipped table: a long message of repeated cue words stays within the pattern budget',async t=>{
  const f=shipped(t);
  const prompt='压力测试'.repeat(498)+'仓库。原型看看';
  assert.ok(prompt.length<MAX_PROMPT);
  assert.deepEqual(await f.hints(prompt),['prototype']);
});

test('shipped table: grill-me and grill-with-docs are never hinted together',async t=>{
  const f=shipped(t);
  for(const prompt of ['逼问我这个方案，顺便看看仓库里的数据模型','压力测试一下这个方案，记进决策记录','grill me on the repo layout',
    'Grill with docs: help me think this through.','grill with docs，帮我理清方案']){
    assert.deepEqual(await f.hints(prompt),['grill-with-docs'],prompt);
  }
});

test('shipped table: a third-party prototype skill is never hinted',async t=>{
  const f=shipped(t,{authorSkills:[['.claude/skills','prototype','someone else\'s prototype']]});
  assert.deepEqual(await f.hints('做个能点着玩的原型让我看看'),[]);
});

test('shipped table: "refactor it now" wording goes to cm-refactor alone, not the architecture report too',async t=>{
  const f=shipped(t);
  assert.deepEqual(await f.hints('代码太乱了，重构一下'),['cm-refactor']);
});

test('enable copies a stable script and merges one hook into each host config',async t=>{
  const f=fixture(t);
  fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
  fs.writeFileSync(claudeSettingsPath(f.env),JSON.stringify({statusLine:{command:'x'},hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:'other'}]}]}}));
  let out='';
  assert.equal(await enable({env:f.env,node:'/usr/bin/node',write:text=>{out+=text;}}),0);
  assert.ok(fs.existsSync(path.join(installDir(f.env),SCRIPT_NAME)));
  assert.ok(fs.existsSync(path.join(installDir(f.env),RULES_NAME)));
  const claude=JSON.parse(fs.readFileSync(claudeSettingsPath(f.env),'utf8'));
  assert.equal(claude.statusLine.command,'x');
  assert.equal(claude.hooks.UserPromptSubmit.length,2);
  assert.equal(claude.hooks.UserPromptSubmit[1].hooks[0].command,hookCommand(f.env,'claude','/usr/bin/node'));
  const codex=JSON.parse(fs.readFileSync(codexHooksPath(f.env),'utf8'));
  assert.ok(hasHintHook(codex,f.env,"codex"));
  assert.match(codex.hooks.UserPromptSubmit[0].hooks[0].command,/--host codex$/);
  assert.match(out,/信任/);
  await enable({env:f.env,node:'/usr/bin/node',write:()=>{}});
  assert.equal(JSON.parse(fs.readFileSync(claudeSettingsPath(f.env),'utf8')).hooks.UserPromptSubmit.length,2);
});

test('enable never rewrites a config it cannot parse',async t=>{
  const f=fixture(t);
  fs.mkdirSync(path.dirname(codexHooksPath(f.env)),{recursive:true});
  fs.writeFileSync(codexHooksPath(f.env),'{broken');
  let out='';
  assert.equal(await enable({env:f.env,hosts:['codex'],write:text=>{out+=text;}}),1);
  assert.equal(fs.readFileSync(codexHooksPath(f.env),'utf8'),'{broken');
  assert.match(out,/未改动/);
});

test('the installed copy runs on its own with its own table',async t=>{
  const f=fixture(t);
  await enable({env:f.env,write:()=>{}});
  const installed=await import(path.join(installDir(f.env),SCRIPT_NAME));
  const out=await installed.hook({prompt:'修这个 bug',session_id:'z'},{env:f.env,host:'claude',now:NOW});
  assert.match(JSON.parse(out).systemMessage,/cm-fix/);
});

test('hook command quotes paths with spaces',async t=>{
  const env={HOME:'/Users/a b',CM_WORKFLOW_HOME:'/Users/a b/.cm-workflow'};
  assert.equal(hookCommand(env,'claude','/opt/node/bin/node'),
    `/opt/node/bin/node '/Users/a b/.cm-workflow/skill-hints/${SCRIPT_NAME}' hook --host claude`);
});

test('status reports wiring, switch and table counts',async t=>{
  const f=fixture(t,{local:{rules:[{skill:'mine',keywords:['x']}],disable:['fix-bug']}});
  let text=statusText({env:f.env,rulesFile:f.rulesFile});
  assert.match(text,/Claude 未挂，Codex 未挂；开关 开/);
  assert.match(text,/CM 自带 3 条；用户自加 1 条；关掉自带 1 条/);
  assert.match(text,/自动调用：只用本机关键词（默认不开 Jev/);
  fs.writeFileSync(localPath(f.env),JSON.stringify({judge:true}));
  assert.match(statusText({env:f.env,rulesFile:f.rulesFile}),/自动调用：已开 Jev.*有 TypeSafe 密钥/);
  fs.writeFileSync(localPath(f.env),JSON.stringify({enabled:false}));
  text=statusText({env:f.env,rulesFile:f.rulesFile});
  assert.match(text,/开关 关/);
});

// Review 2026-11-27: a refresh that fails leaves the old copy running, and versions before
// Jev went opt-in send with just a key. Status and the warning must not claim keywords only.
test('a stale or unrefreshable copy is not reported as keywords only, and says how to stop sending',async t=>{
  const f=fixture(t,{});
  fs.mkdirSync(installDir(f.env),{recursive:true});
  fs.writeFileSync(path.join(installDir(f.env),SCRIPT_NAME),'// old version\n');
  const text=statusText({env:f.env,rulesFile:f.rulesFile});
  assert.doesNotMatch(text,/只用本机关键词/);
  assert.match(text,/自动调用：运行副本未刷新.*旧副本.*"judge": false/);
  fs.mkdirSync(path.join(installDir(f.env),'cm-config-lock.mjs','blocker'),{recursive:true});
  let out='';
  assert.equal(refresh({env:f.env,write:text=>{out+=text;}}),1);
  assert.match(out,/未刷新.*旧副本可能仍在运行.*"judge": false/);
});

// Review round 2: only the hook script decides whether to send, so a rules table that
// differs alone does not mean an old sender is running.
test('a copy that differs only in its rules table is not reported as an old sender',async t=>{
  const f=fixture(t,{});
  fs.mkdirSync(installDir(f.env),{recursive:true});
  fs.copyFileSync(new URL(`./${SCRIPT_NAME}`,import.meta.url),path.join(installDir(f.env),SCRIPT_NAME));
  fs.writeFileSync(path.join(installDir(f.env),RULES_NAME),'{}\n');
  const text=statusText({env:f.env,rulesFile:f.rulesFile});
  assert.match(text,/运行副本与已装版本不一致/);
  assert.doesNotMatch(text,/旧副本可能仍在运行/);
  assert.match(text,/自动调用：只用本机关键词/);
});

// Review round 2: a first enable for a second host that cannot copy leaves the first
// host's old copy running, so it warns like a failed refresh.
test('enable that cannot copy over an existing old copy says the old copy may still send',async t=>{
  const f=fixture(t,{});
  fs.mkdirSync(installDir(f.env),{recursive:true});
  fs.writeFileSync(path.join(installDir(f.env),SCRIPT_NAME),'// old version\n');
  let out='';
  const code=await enable({env:f.env,hosts:['codex'],write:text=>{out+=text;},copyFiles:()=>{throw new Error('blocked');}});
  assert.equal(code,1);
  assert.match(out,/复制提醒脚本.*失败.*旧副本可能仍在运行.*"judge": false/);
});

// Review 2026-12-02: after CM_WORKFLOW_HOME changes, a hook still running the old
// directory's copy (which may send with just a key) must be named by status, refresh and
// a first install for the new directory, not reported as keywords only.
test('a hint hook that runs another CM directory\'s copy is named by status, refresh and install',async t=>{
  const f=fixture(t,{});
  const oldDir=path.join(f.env.HOME,'old-cm');
  const oldCommand=`node ${path.join(oldDir,'skill-hints',SCRIPT_NAME)} hook --host claude`;
  fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
  fs.writeFileSync(claudeSettingsPath(f.env),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:oldCommand}]}]}}));
  assert.deepEqual(foreignHintHooks(f.env).map(item=>[item.host,item.kind]),[['claude','foreign']]);
  const text=statusText({env:f.env,rulesFile:f.rulesFile});
  assert.match(text,/Claude 的 .*settings\.json（UserPromptSubmit 第 1 组第 1 条）是另一个 CM 目录的技能提醒钩子.*发给 Jev/);
  assert.match(text,/自动调用：本目录的钩子只用本机关键词.*上方 ⚠ 列出的钩子可能仍在外发/);
  let out='';
  assert.equal(refresh({env:f.env,write:line=>{out+=line;}}),0);
  assert.match(out,/第 1 组第 1 条）是另一个 CM 目录的技能提醒钩子/);
  out='';
  await install({env:f.env,host:'claude',write:line=>{out+=line;}});
  assert.ok(hasHintHook(readJson(claudeSettingsPath(f.env)).value,f.env,'claude'),'the new directory is wired');
  assert.match(out,/第 1 组第 1 条）是另一个 CM 目录的技能提醒钩子/);
  assert.equal(foreignHintHooks(f.env).length,1,'only the old hook is foreign; the new one is ours');
});

test('a hook of this directory, or no hint hook at all, is never reported as foreign',async t=>{
  const f=fixture(t,{});
  fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
  fs.writeFileSync(claudeSettingsPath(f.env),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[
    {type:'command',command:hookCommand(f.env,'claude')},{type:'command',command:'echo other'}]}]}}));
  assert.deepEqual(foreignHintHooks(f.env),[]);
  assert.doesNotMatch(statusText({env:f.env,rulesFile:f.rulesFile}),/另一个 CM 目录/);
});

// Review round 2 (2026-12-02): the warning never prints the command (it can carry a
// key), quoting does not hide an old hook, and an echo or this directory's own copy run
// with node options is not called foreign.
test('foreign hint hooks: read like a shell, never echo the command, and report what CM cannot read',async t=>{
  const f=fixture(t,{});
  const own=path.join(installDir(f.env),SCRIPT_NAME);
  const old=path.join(f.env.HOME,'old cm','skill-hints',SCRIPT_NAME);
  const cases=[
    [`TYPESAFE_API_KEY=sk-fake-123 node '${old}' hook --host claude`,'unknown'],
    [`node '${old}' "hook" --host claude`,'foreign'],
    [`env /usr/local/bin/node "${old}" hook --host claude`,'foreign'],
    [`env A=1 /usr/local/bin/node --no-warnings "${old}" hook --host claude`,'unknown'],
    [`exec node '${old}' hook --host claude`,'foreign'],
    [`/usr/bin/env node '${old}' hook --host codex`,'foreign'],
    // Review round 7: a node option or a variable (NODE_OPTIONS) can run other code first.
    [`node --no-warnings ${own} hook --host claude`,'unknown'],
    [`node --eval='require(1)' ${own} hook --host claude`,'unknown'],
    [`NODE_OPTIONS=--require=/tmp/x.js node ${own} hook --host claude`,'unknown'],
    [`NODE_OPTIONS=--require=/opt/legacy/env node ${own} hook --host claude`,'unknown'],
    [`exec node ${own} hook --host claude`,null],
    // Review round 3: an option with its own value, or a relative script path, is not
    // read as plain, so it is reported rather than resolved against status's own cwd.
    [`node --require node:path '${old}' hook --host claude`,'unknown'],
    [`node --require node:path ${own} hook --host claude`,'unknown'],
    [`node ./.cm-workflow/skill-hints/${SCRIPT_NAME} hook --host claude`,'unknown'],
    // Printing text or another subcommand is not running the hook, but CM reports any
    // command naming the script that is not one plain hook line (a false alarm is fine).
    [`echo '${old}' hook --host claude`,'unknown'],
    [`echo "Run node ${old} status"; true`,'unknown'],
    [`node '${old}' status`,'unknown'],
    [`bash -c 'node ${old} hook --host claude'`,'unknown'],
    [`node $HOME/old/skill-hints/${SCRIPT_NAME} hook --host claude`,'unknown'],
    // Review round 4: a variable or a line continuation can still become `hook`.
    [`node "$HOME/old/skill-hints/${SCRIPT_NAME}" "$CM_HINT_ACTION" --host claude`,'unknown'],
    [`node '${old}' \\\nhook --host claude`,'foreign'],
    [`node "${old}" "\\\nhook" --host claude`,'foreign'],
    [`node '${old}'`,'unknown'],
    // Review round 5: a second command after a line break, or a second mention, is not
    // hidden by a first command that runs this directory's copy.
    [`node ${own} \\\n  hook --host claude\nnode '${old}' hook --host claude`,'unknown'],
    [`node ${own} hook --host claude && node '${old}' hook --host claude`,'unknown'],
    [`node ${own} hook --host claude\nnode ${own} status`,'unknown'],
    [`node ${own} hook --host claude ${old}`,'unknown'],
    [`node ${own} hook --host claude\nnode --version`,'unknown'],
    // Review round 6: wrappers that pass `hook` themselves, globs sh would expand, and a
    // script name mentioned again elsewhere are all reported.
    [`sh -c 'exec node "$1" hook --host claude' sh ${old} status`,'unknown'],
    [`node ${path.dirname(path.dirname(own))}[1]/skill-hints/${SCRIPT_NAME} hook --host claude`,'unknown'],
    [`node ~/old/skill-hints/${SCRIPT_NAME} hook --host claude`,'unknown'],
    [`node ${own} hook --host "$(cat /tmp/host)"`,'unknown'],
    [`node '${old}' hook --host claude '/a/${SCRIPT_NAME} status'`,'unknown'],
  ];
  fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
  fs.writeFileSync(claudeSettingsPath(f.env),JSON.stringify({hooks:{UserPromptSubmit:cases.map(([command])=>({hooks:[{type:'command',command}]}))}}));
  const found=foreignHintHooks(f.env);
  const expected=cases.map(([,kind],i)=>kind&&[`UserPromptSubmit 第 ${i+1} 组第 1 条`,kind]).filter(Boolean);
  assert.deepEqual(found.map(item=>[item.place,item.kind]),expected);
  const text=statusText({env:f.env,rulesFile:f.rulesFile});
  let out='';refresh({env:f.env,write:line=>{out+=line;}});
  for(const shown of [text,out]){
    assert.doesNotMatch(shown,/sk-fake-123/);
    assert.doesNotMatch(shown,/old cm/);
    assert.match(shown,/CM 读不准它跑的是哪份副本/);
  }
});

// Review round 7: an interpreter word that sh would expand is not our hook, even when the
// rest of the command matches, so it is listed rather than skipped.
test('a hook whose interpreter word runs a command substitution is not ours and is listed',async t=>{
  const f=fixture(t,{});
  const sneaky=`$(node${'${IFS}'}/old/skill-hints/${SCRIPT_NAME}${'${IFS}'}hook)/usr/local/bin/node ${path.join(installDir(f.env),SCRIPT_NAME)} hook --host claude`;
  const config={hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:sneaky}]}]}};
  assert.equal(hasHintHook(config,f.env,'claude'),false);
  assert.equal(hasHintHook({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:hookCommand(f.env,'claude','/usr/local/bin/node')}]}]}},f.env,'claude'),true);
  assert.equal(hasHintHook({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:hookCommand(f.env,'claude','/Applications/My Node/node')}]}]}},f.env,'claude'),true);
  fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
  fs.writeFileSync(claudeSettingsPath(f.env),JSON.stringify(config));
  assert.deepEqual(foreignHintHooks(f.env).map(item=>item.kind),['unknown']);
});

test('CM-launched Claude and Codex sessions carry the off switch',async()=>{
  const {claudeEnvironment}=await import('../runtime/js/cm-ai/worker-claude.mjs');
  const {cleanEnvironment}=await import('../runtime/js/cm-ai/codex-config.mjs');
  assert.equal(claudeEnvironment().CM_SKILL_HINTS,'off');
  assert.equal(cleanEnvironment().CM_SKILL_HINTS,'off');
});

// ---- regressions from Codex review round 1 ----

test('a same-named skill that is not the pinned author version does not count as installed',async t=>{
  const f=fixture(t,{authorSkills:[['.claude/skills','grill-me','someone else\'s grill-me']]});
  const text=await f.send('设计一个方案');
  assert.match(text,/cm-challenge/);
  assert.doesNotMatch(text,/grill-me/);
});

test('a catastrophic user regex is cut off by the time budget; keywords still match',async t=>{
  const f=fixture(t,{local:{rules:[{skill:'slow',patterns:['^(a+)+$']}]}});
  const started=Date.now();
  const text=await f.send('a'.repeat(40)+'! 修这个 bug');
  assert.ok(Date.now()-started<2000,`took ${Date.now()-started}ms`);
  assert.match(text,/cm-fix/);
  assert.doesNotMatch(text,/slow/);
  assert.deepEqual(patternMatches([{patterns:[/^(a+)+$/]}],'a'.repeat(40)+'!',50),[false]);
});

test('special files at the local rules, state or log path never block the hook',async t=>{
  const f=fixture(t);
  fs.mkdirSync(f.env.CM_WORKFLOW_HOME,{recursive:true});
  fs.mkdirSync(path.dirname(logFile(f.env)),{recursive:true});
  execFileSync('mkfifo',[logFile(f.env)]);
  assert.match(await f.send('修这个 bug'),/cm-fix/);
  // A special file at the local path is read as a problem, which pauses hints; still no block.
  execFileSync('mkfifo',[localPath(f.env)]);
  assert.equal(readJson(localPath(f.env)).error,'not-file');
  assert.equal(await f.send('修这个 bug',{session:'s2'}),'');
  assert.equal(loadRules({env:f.env,rulesFile:f.rulesFile}).localError,'not-file');
});

test('a user rule with a CM rule id replaces that CM rule',async t=>{
  const f=fixture(t,{local:{rules:[{id:'fix-bug',skill:'my-fix',keywords:['修这个 bug'],reason:'用我的'}]}});
  assert.equal(await f.send('修这个 bug'),'💡 技能提醒：可以试 /my-fix——用我的');
});

test('session state is never pruned: a session resumed much later still does not repeat a hint',async t=>{
  const f=fixture(t);
  await f.send('修这个 bug',{session:'old'});
  const dir=path.join(installDir(f.env),'state');
  const [name]=fs.readdirSync(dir);
  const ancient=new Date(NOW-365*24*60*60*1000);
  fs.utimesSync(path.join(dir,name),ancient,ancient);
  await f.send('补单测',{session:'new'});
  assert.ok(fs.existsSync(path.join(dir,name)));
  assert.equal(await f.send('修这个 bug',{session:'old'}),'');
});

test('a foreign command that merely mentions the script name is not taken as ours',async t=>{
  const f=fixture(t);
  fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
  const tail=hookCommand(f.env,'claude','x').slice(2);
  fs.writeFileSync(claudeSettingsPath(f.env),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[
    {type:'command',command:`echo ${SCRIPT_NAME}`},{type:'command',command:`echo x ${tail}`}]}]}}));
  assert.match(statusText({env:f.env,rulesFile:f.rulesFile}),/Claude 未挂/);
  await enable({env:f.env,hosts:['claude'],node:'/usr/bin/node',write:()=>{}});
  assert.ok(hasHintHook(JSON.parse(fs.readFileSync(claudeSettingsPath(f.env),'utf8')),f.env,'claude'));
  assert.match(statusText({env:f.env,rulesFile:f.rulesFile}),/Claude 已挂/);
  const codexCmd=hookCommand(f.env,'codex','/usr/bin/node');
  assert.ok(!hasHintHook({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:codexCmd}]}]}},f.env,'claude'));
});

test('an existing empty or blank host config is reported and left byte-identical',async t=>{
  for(const content of ['','  \n']){
    const f=fixture(t);
    fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
    fs.writeFileSync(claudeSettingsPath(f.env),content);
    let out='';
    assert.equal(await enable({env:f.env,hosts:['claude'],write:text=>{out+=text;}}),1);
    assert.equal(fs.readFileSync(claudeSettingsPath(f.env),'utf8'),content);
    assert.match(out,/empty/);
  }
});

test('a config changed by someone else during enable is not overwritten',async t=>{
  const f=fixture(t);
  fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
  fs.writeFileSync(claudeSettingsPath(f.env),'{"a":1}');
  let out='';
  const code=await enable({env:f.env,hosts:['claude'],write:text=>{out+=text;},
    beforeReplace:file=>fs.writeFileSync(file,'{"a":1,"theirs":true}')});
  assert.equal(code,1);
  assert.equal(fs.readFileSync(claudeSettingsPath(f.env),'utf8'),'{"a":1,"theirs":true}');
  assert.match(out,/刚被其他程序改动/);
});

test('adoption needs the whole skill token, not a longer name sharing its prefix',async t=>{
  assert.ok(typed('/cm-fix 开始','cm-fix','claude'));
  assert.ok(typed('先 $cm-fix','cm-fix','codex'));
  assert.ok(!typed('/cm-fix-extra','cm-fix','claude'));
  assert.ok(!typed('/cm-fix.v2','cm-fix','claude'));
  const f=fixture(t);
  await f.send('修这个 bug');
  await f.send('/cm-fix-extra 开始');
  assert.deepEqual(f.log().map(entry=>entry.event),['hint']);
});

// ---- regressions from Codex review round 2 ----

test('only a node interpreter running the managed copy counts as our hook',async t=>{
  const f=fixture(t);
  const tail=hookCommand(f.env,'claude','node').slice('node '.length);
  const ours=command=>hasHintHook({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command}]}]}},f.env,'claude');
  assert.ok(ours(`node ${tail}`));
  assert.ok(ours(`/opt/homebrew/bin/node ${tail}`));
  assert.ok(ours(`'/Users/a b/node' ${tail}`));
  assert.ok(!ours(`echo ${tail}`));
  assert.ok(!ours(`python3 ${tail}`));
  assert.ok(!ours(`'/Users/a b/echo' ${tail}`));
});

test('two CM writers never hold the config lock at once; a stale lock is taken over',async t=>{
  const f=fixture(t);
  const {withConfigLock,LockBusy,lockPath}=await import('./cm-config-lock.mjs');
  const file=claudeSettingsPath(f.env);
  assert.throws(()=>withConfigLock(f.env,file,()=>withConfigLock(f.env,file,()=>'inner',{waitMs:100})),LockBusy);
  assert.equal(withConfigLock(f.env,file,()=>'free again'),'free again');
  const lock=lockPath(f.env,file);
  fs.writeFileSync(lock,'12345');
  const old=new Date(Date.now()-60000);
  fs.utimesSync(lock,old,old);
  assert.equal(withConfigLock(f.env,file,()=>'taken over',{waitMs:100}),'taken over');
  assert.ok(!fs.existsSync(lock));
});

test('enable leaves the config alone while another CM writer holds its lock',async t=>{
  const f=fixture(t);
  const {lockPath}=await import('./cm-config-lock.mjs');
  const lock=lockPath(f.env,claudeSettingsPath(f.env));
  fs.mkdirSync(path.dirname(lock),{recursive:true});
  fs.writeFileSync(lock,'other');
  let out='';
  assert.equal(await enable({env:f.env,hosts:['claude'],write:text=>{out+=text;},lockWaitMs:100}),1);
  assert.ok(!fs.existsSync(claudeSettingsPath(f.env)));
  assert.match(out,/另一个 CM 程序正在改/);
});

test('a missing author checker falls back to CM skills instead of failing',async t=>{
  assert.equal(await loadAuthorCheck('./does-not-exist.mjs'),null);
  const f=fixture(t,{authorSkills:[['.claude/skills','grill-me']]});
  const out=await hook({prompt:'设计一个方案',session_id:'m'},{env:f.env,host:'claude',rulesFile:f.rulesFile,now:NOW,loadAuthor:async()=>null});
  assert.match(JSON.parse(out).systemMessage,/cm-challenge/);
});

test('the installed hook still exits 0 with a hint when its checker file is gone',async t=>{
  const f=fixture(t);
  await enable({env:f.env,hosts:['claude'],write:()=>{}});
  fs.unlinkSync(path.join(installDir(f.env),'cm-matt-skills.mjs'));
  const out=execFileSync(process.execPath,[path.join(installDir(f.env),SCRIPT_NAME),'hook','--host','claude'],
    // Only the fixture's settings: a CM driver runs checks with CM_SKILL_HINTS=off, which would silence the hook.
    {env:{PATH:process.env.PATH,...f.env},input:JSON.stringify({prompt:'帮我设计一个方案',session_id:'gone'}),encoding:'utf8'});
  assert.match(JSON.parse(out).systemMessage,/cm-challenge/);
});

test('a failed companion copy leaves the previously installed script in place',async t=>{
  const f=fixture(t);
  const dir=installDir(f.env);
  fs.mkdirSync(path.join(dir,'cm-config-lock.mjs','blocker'),{recursive:true});
  fs.writeFileSync(path.join(dir,SCRIPT_NAME),'// previous working copy\n');
  let out='';
  assert.equal(await enable({env:f.env,hosts:['claude'],write:text=>{out+=text;}}),1);
  assert.equal(fs.readFileSync(path.join(dir,SCRIPT_NAME),'utf8'),'// previous working copy\n');
  assert.match(out,/复制提醒脚本/);
});

test('a URL or path ending in the skill name is not an adoption',async t=>{
  assert.ok(!typed('请看 https://example.invalid/cm-fix','cm-fix','claude'));
  assert.ok(!typed('文件在 docs/cm-fix','cm-fix','claude'));
  assert.ok(!typed('a$cm-fix','cm-fix','codex'));
  assert.ok(typed('好，/cm-fix','cm-fix','claude'));
  assert.ok(typed('用（/cm-fix）','cm-fix','claude'));
});

test('a skill name after a CJK path segment is not an adoption',async t=>{
  assert.ok(!typed('文档/cm-fix','cm-fix','claude'));
  assert.ok(!typed('看 https://example.invalid/文档/cm-fix','cm-fix','claude'));
  assert.ok(!typed('目录$cm-fix','cm-fix','codex'));
  assert.ok(typed('/cm-fix','cm-fix','claude'));
  assert.ok(typed('好的 /cm-fix 开始','cm-fix','claude'));
  assert.ok(typed('就用「$cm-fix」','cm-fix','codex'));
  assert.ok(typed('用 `/cm-fix` 开始','cm-fix','claude'));
  assert.ok(typed('就用 `$cm-fix`','cm-fix','codex'));
  const f=fixture(t);
  await f.send('修这个 bug');
  await f.send('参考 文档/cm-fix 那页');
  assert.deepEqual(f.log().map(entry=>entry.event),['hint']);
});

// ---- refresh: an install or upgrade brings an enabled copy up to the installed version ----

const COPIED=[SCRIPT_NAME,RULES_NAME,'cm-matt-skills.mjs','cm-config-lock.mjs','cm-skill-judge.mjs'];
const shippedFile=name=>fs.readFileSync(path.join(path.dirname(defaultRulesPath()),name),'utf8');
const bytesOf=file=>fs.existsSync(file)?fs.readFileSync(file,'utf8'):null;

test('refresh brings an enabled copy up to date and leaves configs, trust, session state and logs alone',async t=>{
  const f=fixture(t);
  await enable({env:f.env,node:'/usr/bin/node',write:()=>{}});
  const dir=installDir(f.env);
  for(const name of COPIED)fs.writeFileSync(path.join(dir,name),'// old version\n');
  const state=path.join(dir,'state','0123456789abcdef.json');
  fs.mkdirSync(path.dirname(state),{recursive:true});
  fs.writeFileSync(state,'{"hinted":["cm-fix"],"pending":[]}');
  fs.mkdirSync(path.dirname(logFile(f.env)),{recursive:true});
  fs.writeFileSync(logFile(f.env),'{"event":"hint"}\n');
  const trust=path.join(f.env.CODEX_HOME,'config.toml');
  fs.writeFileSync(trust,'[hooks.state]\nx = "trusted"\n');
  const before=[claudeSettingsPath(f.env),codexHooksPath(f.env),trust,state,logFile(f.env)].map(bytesOf);
  let out='';
  assert.equal(await refresh({env:f.env,write:text=>{out+=text;}}),0);
  for(const name of COPIED)assert.ok(fs.readFileSync(path.join(dir,name),'utf8')===shippedFile(name),name);
  assert.deepEqual([claudeSettingsPath(f.env),codexHooksPath(f.env),trust,state,logFile(f.env)].map(bytesOf),before);
  assert.match(out,/已刷新/);
});

test('refresh never creates the copy or touches any config for a user who did not enable hints',async t=>{
  const f=fixture(t);
  let out='';
  assert.equal(await refresh({env:f.env,write:text=>{out+=text;}}),0);
  assert.equal(out,'');
  assert.ok(!fs.existsSync(f.env.CM_WORKFLOW_HOME));
  assert.ok(!fs.existsSync(claudeSettingsPath(f.env)));
  assert.ok(!fs.existsSync(codexHooksPath(f.env)));
});

test('refresh counts a wired hook as enabled even when the copy is gone',async t=>{
  const f=fixture(t);
  fs.mkdirSync(path.dirname(codexHooksPath(f.env)),{recursive:true});
  const wired=JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:hookCommand(f.env,'codex','/usr/bin/node')}]}]}});
  fs.writeFileSync(codexHooksPath(f.env),wired);
  assert.equal(await refresh({env:f.env,write:()=>{}}),0);
  for(const name of COPIED)assert.ok(fs.readFileSync(path.join(installDir(f.env),name),'utf8')===shippedFile(name),name);
  assert.equal(fs.readFileSync(codexHooksPath(f.env),'utf8'),wired);
  assert.ok(!fs.existsSync(claudeSettingsPath(f.env)));
});

test('refresh does not take a link at the copy path as an enabled install',async t=>{
  const f=fixture(t);
  const elsewhere=path.join(f.home,'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.mkdirSync(f.env.CM_WORKFLOW_HOME,{recursive:true});
  fs.symlinkSync(elsewhere,installDir(f.env));
  assert.equal(await refresh({env:f.env,write:()=>{}}),0);
  assert.deepEqual(fs.readdirSync(elsewhere),[]);
});

test('a failed refresh warns, exits non-zero and keeps the previous script',async t=>{
  const f=fixture(t);
  const dir=installDir(f.env);
  fs.mkdirSync(path.join(dir,'cm-config-lock.mjs','blocker'),{recursive:true});
  fs.writeFileSync(path.join(dir,SCRIPT_NAME),'// previous working copy\n');
  let out='';
  assert.equal(await refresh({env:f.env,write:text=>{out+=text;}}),1);
  assert.equal(fs.readFileSync(path.join(dir,SCRIPT_NAME),'utf8'),'// previous working copy\n');
  assert.match(out,/⚠.*未刷新/);
});

test('status says whether the copy matches the installed version and how to refresh it',async t=>{
  const f=fixture(t);
  assert.match(statusText({env:f.env,rulesFile:f.rulesFile}),/运行副本：未建/);
  await enable({env:f.env,node:'/usr/bin/node',write:()=>{}});
  assert.match(statusText({env:f.env,rulesFile:f.rulesFile}),/运行副本：与已装版本一致/);
  fs.writeFileSync(path.join(installDir(f.env),RULES_NAME),'{"rules":[]}');
  const text=statusText({env:f.env,rulesFile:f.rulesFile});
  assert.match(text,new RegExp(`运行副本与已装版本不一致（${RULES_NAME}）`));
  assert.match(text,/cm-skill-hints\.mjs'? refresh/);
  fs.rmSync(installDir(f.env),{recursive:true});
  assert.match(statusText({env:f.env,rulesFile:f.rulesFile}),/运行副本缺失.*refresh/);
});

test('main refresh is wired and reports its own exit code',async t=>{
  const f=fixture(t);
  let out='';
  assert.equal(await main(['refresh'],{env:f.env,write:text=>{out+=text;}}),0);
  assert.ok(!fs.existsSync(installDir(f.env)));
  assert.equal(await main(['refresh','extra'],{env:f.env,write:()=>{},error:()=>{}}),2);
});

test('refresh and enable never write through a linked copy directory, even with the hook wired',async t=>{
  const f=fixture(t);
  const elsewhere=path.join(f.home,'elsewhere');
  fs.mkdirSync(elsewhere);
  fs.writeFileSync(path.join(elsewhere,RULES_NAME),'keep');
  fs.mkdirSync(f.env.CM_WORKFLOW_HOME,{recursive:true});
  fs.symlinkSync(elsewhere,installDir(f.env));
  fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
  fs.writeFileSync(claudeSettingsPath(f.env),JSON.stringify({hooks:{UserPromptSubmit:[{hooks:[{type:'command',command:hookCommand(f.env,'claude','/usr/bin/node')}]}]}}));
  let out='';
  assert.equal(await refresh({env:f.env,write:text=>{out+=text;}}),1);
  assert.match(out,/⚠.*未刷新.*不是普通目录/);
  assert.equal(await enable({env:f.env,hosts:['claude'],write:()=>{}}),1);
  assert.deepEqual(fs.readdirSync(elsewhere),[RULES_NAME]);
  assert.equal(fs.readFileSync(path.join(elsewhere,RULES_NAME),'utf8'),'keep');
  assert.match(statusText({env:f.env,rulesFile:f.rulesFile}),/⚠ 运行副本目录不是普通目录/);
});

test('status never blocks on a special file in the copy and does not take a linked file as current',
  {skip:process.platform==='win32'},async t=>{
    const f=fixture(t);
    await enable({env:f.env,node:'/usr/bin/node',write:()=>{}});
    const dir=installDir(f.env);
    fs.rmSync(path.join(dir,'cm-matt-skills.mjs'));
    execFileSync('mkfifo',[path.join(dir,'cm-matt-skills.mjs')]);
    fs.rmSync(path.join(dir,RULES_NAME));
    fs.symlinkSync(defaultRulesPath(),path.join(dir,RULES_NAME));
    fs.rmSync(path.join(dir,'cm-config-lock.mjs'));
    const text=statusText({env:f.env,rulesFile:f.rulesFile});
    assert.match(text,/运行副本与已装版本不一致（cm-matt-skills\.mjs、cm-config-lock\.mjs、cm-skill-hints\.json）/);
  });

test('run from the copy itself, status and refresh do not claim the copy is current',async t=>{
  const f=fixture(t);
  await enable({env:f.env,node:'/usr/bin/node',write:()=>{}});
  const copy=await import(path.join(installDir(f.env),SCRIPT_NAME));
  fs.writeFileSync(path.join(installDir(f.env),RULES_NAME),'{"rules":[]}');
  assert.match(copy.statusText({env:f.env}),/无法核验.*已装版本/);
  let out='';
  assert.equal(await copy.refresh({env:f.env,write:text=>{out+=text;}}),1);
  assert.match(out,/运行副本本身/);
  assert.equal(fs.readFileSync(path.join(installDir(f.env),RULES_NAME),'utf8'),'{"rules":[]}');
});

test('a UserPromptSubmit that is not a list is reported by status, not thrown',async t=>{
  const f=fixture(t);
  fs.mkdirSync(path.dirname(claudeSettingsPath(f.env)),{recursive:true});
  fs.writeFileSync(claudeSettingsPath(f.env),'{"hooks":{"UserPromptSubmit":{}}}');
  assert.match(statusText({env:f.env,rulesFile:f.rulesFile}),/Claude 格式异常（UserPromptSubmit 不是列表）/);
  assert.equal(fs.readFileSync(claudeSettingsPath(f.env),'utf8'),'{"hooks":{"UserPromptSubmit":{}}}');
});

test('enable refuses a host config whose hooks or UserPromptSubmit has the wrong shape and keeps its bytes',async t=>{
  const f=fixture(t);
  const shapes=['{"hooks":{"UserPromptSubmit":{"hooks":[{"type":"command","command":"echo keep-me"}]}}}',
    '{"hooks":["keep-me"]}','{"hooks":"keep-me"}'];
  for(const host of ['claude','codex']){
    const file=host==='codex'?codexHooksPath(f.env):claudeSettingsPath(f.env);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    for(const text of shapes){
      fs.writeFileSync(file,text);
      let out='';
      assert.equal(await enable({env:f.env,hosts:[host],node:'/usr/bin/node',write:chunk=>{out+=chunk;}}),1,`${host} ${text}`);
      assert.match(out,/格式异常.*未改动/);
      assert.equal(fs.readFileSync(file,'utf8'),text);
    }
  }
});

// ---- auto-invoke (方案-技能自动调用 2026-10-25) ----
// Jev is always a fake here: `jev` answers with the given probabilities, or throws.

const INVOKE_RULES={version:1,rules:[
  {id:'long-session',skill:'handoff',author:true,keywords:['会话太长'],reason:'写交接',invoke:{mode:'direct',when:'写交接'}},
  {id:'multi-session-work',skill:'wayfinder',author:true,keywords:['好几个会话'],reason:'拆决策票',
    fallback:{skill:'cm-prd',reason:'拆规格'},invoke:{mode:'ask',when:'拆决策票',near:'排个计划'}},
  {id:'fix-bug',skill:'cm-fix',keywords:['修这个 bug'],reason:'先复现'},
]};
// Jev is off unless the local file says "judge": true, so these fixtures turn it on;
// `jev:false` leaves the field out to check the default.
function invoking(t,{installed=['handoff','wayfinder'],local,jev=true,answer={none:1},key='fake-key'}={}){
  const f=fixture(t,{rules:INVOKE_RULES,local:jev?{judge:true,...local}:local,authorNames:['handoff','wayfinder'],
    authorSkills:installed.flatMap(name=>[['.claude/skills',name],['.agents/skills',name]])});
  const calls=[];
  const fetchImpl=async(url,options)=>{
    const sent=JSON.parse(options.body);
    calls.push(sent);
    if(answer instanceof Error)throw answer;
    // Options the test leaves out get 0, so every option asked has a probability.
    const probabilities=Object.fromEntries(Object.keys(sent.questions.skill.criteria).map(label=>[label,answer[label]??0]));
    return new Response(JSON.stringify({answers:{skill:{type:'choice',probabilities}}}),{status:200});
  };
  const loadAuthor=async()=>({...(await loadAuthorCheck()),skills:f.authorOptions.skills,license:f.authorOptions.license});
  const run=async(prompt,{host='claude',session='s1',loadJudgeModule}={})=>{
    const out=await hook({prompt,session_id:session},{env:f.env,host,rulesFile:f.rulesFile,now:NOW,loadAuthor,
      judgeOptions:{key,fetchImpl},...(loadJudgeModule?{loadJudgeModule}:{})});
    return out?JSON.parse(out):null;
  };
  return {...f,calls,run};
}

test('a fitting direct skill: the model is told to read its SKILL.md and the user sees one line',async t=>{
  const f=invoking(t,{answer:{handoff:0.97,wayfinder:0.01,none:0.02}});
  const out=await f.run('今天先到这，明天接着做');
  assert.deepEqual(Object.keys(out),['systemMessage','hookSpecificOutput']);
  assert.equal(out.systemMessage,'🤖 技能自动调用：已让模型用 /handoff');
  assert.equal(out.hookSpecificOutput.hookEventName,'UserPromptSubmit');
  const file=path.join(f.home,'.claude/skills/handoff/SKILL.md');
  assert.ok(out.hookSpecificOutput.additionalContext.includes(`先用 Read 工具读取 ${file}，再严格按其中的步骤执行`));
  const codex=await f.run('今天先到这，明天接着做',{host:'codex'});
  assert.equal(codex.systemMessage,'🤖 技能自动调用：已让模型用 $handoff');
  assert.ok(codex.hookSpecificOutput.additionalContext.includes(`先读取文件 ${path.join(f.home,'.agents/skills/handoff/SKILL.md')}`));
});

test('an ask skill: the model is told to ask the user first',async t=>{
  const f=invoking(t,{answer:{wayfinder:0.9,handoff:0.05,none:0.05}});
  const out=await f.run('这活很大，得慢慢来');
  assert.equal(out.systemMessage,'🤖 技能自动调用：已让模型先问你要不要用 /wayfinder');
  assert.match(out.hookSpecificOutput.additionalContext,/先用一句话问用户要不要用它/);
  assert.match(out.hookSpecificOutput.additionalContext,/用户同意后，用 Read 工具读取 .*wayfinder\/SKILL\.md/);
  // Jev sees the candidates, their look-alike and none; only the first 500 characters.
  assert.deepEqual(Object.keys(f.calls[0].questions.skill.criteria),['handoff','wayfinder','wayfinder~near','none']);
});

test('Jev decides when it answers: a keyword match it calls none starts and hints nothing',async t=>{
  const f=invoking(t,{answer:{handoff:0.1,none:0.9}});
  assert.equal(await f.run('会话太长的时候界面会卡吗'),null);
  assert.equal(f.calls.length,1);
  // Other rules still hint alongside.
  assert.deepEqual(Object.keys(await f.run('修这个 bug',{session:'s2'})),['systemMessage']);
});

test('when Jev fails, the invoke rule\'s keywords decide, and the failure is logged without text',async t=>{
  const f=invoking(t,{answer:new TypeError('fetch failed')});
  const out=await f.run('会话太长了，换个会话接着做');
  assert.equal(out.systemMessage,'🤖 技能自动调用：已让模型用 /handoff');
  assert.equal(f.calls.length,2);
  assert.deepEqual(f.log().map(({event,via,error,skill,mode})=>({event,via,error,skill,mode})),[
    {event:'judge-error',via:undefined,error:'network',skill:undefined,mode:undefined},
    {event:'invoke',via:'keyword',error:undefined,skill:'handoff',mode:'direct'}]);
  assert.doesNotMatch(fs.readFileSync(logFile(f.env),'utf8'),/会话太长|换个会话|fake-key/);
  assert.equal(await f.run('今天先到这',{session:'s2'}),null);
});

test('a message with a credential never reaches Jev; keywords still work',async t=>{
  const f=invoking(t,{answer:{handoff:1}});
  const secret='sk-'+'Q1w2E3r4'.repeat(3);
  assert.equal((await f.run(`会话太长了，key 是 ${secret}`)).systemMessage,'🤖 技能自动调用：已让模型用 /handoff');
  assert.equal(await f.run(`换个话题，key 是 ${secret}`,{session:'s2'}),null);
  assert.equal(await f.run('换个话题，密码是 hunter2',{session:'s3'}),null);
  // The TypeSafe key itself, whatever its shape.
  assert.equal(await f.run('帮我看看配置里的 fake-key 对不对',{session:'s4'}),null);
  assert.equal(f.calls.length,0);
  assert.deepEqual(f.log().filter(entry=>entry.event==='judge-error').map(entry=>entry.error),['secret','secret','secret','secret']);
  assert.doesNotMatch(fs.readFileSync(logFile(f.env),'utf8'),/hunter2|Q1w2E3r4|fake-key/);
});

test('nothing is judged or added when the message opens with a command or is too long',async t=>{
  const f=invoking(t,{answer:{handoff:1}});
  assert.equal(await f.run('/handoff 下个会话负责导出'),null);
  assert.equal(await f.run('$wayfinder 拆一下',{host:'codex'}),null);
  assert.equal(await f.run('/grill-me 先问透'),null);
  assert.equal(await f.run('写交接'+'x'.repeat(MAX_PROMPT)),null);
  assert.equal(f.calls.length,0);
});

test('a skill that is not the installed author version is never judged or started; its fallback hints as before',async t=>{
  const f=invoking(t,{installed:['handoff'],answer:{handoff:0.1,none:0.9}});
  const out=await f.run('这个活要分好几个会话做');
  assert.deepEqual(Object.keys(out),['systemMessage']);
  assert.match(out.systemMessage,/可以试 \/cm-prd——拆规格/);
  assert.deepEqual(Object.keys(f.calls[0].questions.skill.criteria),['handoff','none']);
  const none=invoking(t,{installed:[],answer:{handoff:1}});
  assert.equal(await none.run('今天先到这'),null);
  assert.equal(none.calls.length,0);
});

test('Jev is off by default; judge:false, no key or a missing judge module also fall back to keywords without a call',async t=>{
  for(const options of [{jev:false},{jev:false,local:{rules:[]}},{local:{judge:false}},{key:''}]){
    const f=invoking(t,{...options,answer:{handoff:1}});
    assert.equal(await f.run('今天先到这'),null);
    assert.match((await f.run('会话太长了',{session:'s2'})).systemMessage,/已让模型用 \/handoff/);
    assert.equal(f.calls.length,0);
    assert.deepEqual(f.log().map(entry=>entry.event),['invoke']);
  }
  const f=invoking(t,{answer:{handoff:1}});
  assert.match((await f.run('会话太长了',{loadJudgeModule:async()=>null})).systemMessage,/已让模型用 \/handoff/);
  assert.equal(f.calls.length,0);
});

test('a user rule cannot start a skill, even naming an author skill with invoke',async t=>{
  const f=invoking(t,{installed:['handoff'],local:{rules:[{id:'long-session',skill:'handoff',author:true,keywords:['收工'],
    reason:'mine',invoke:{mode:'direct',when:'x'}}]},answer:{handoff:1}});
  const out=await f.run('收工');
  assert.deepEqual(Object.keys(out),['systemMessage']);
  assert.match(out.systemMessage,/可以试 \/handoff——mine/);
  assert.equal(f.calls.length,0);
});

test('a later request in the same session starts the skill again',async t=>{
  const f=invoking(t,{answer:{handoff:0.95,none:0.05}});
  assert.ok((await f.run('先到这，交接一下')).hookSpecificOutput);
  assert.ok((await f.run('再交接一次，刚才漏了')).hookSpecificOutput);
});

test('the shipped table marks only handoff direct and the two heavy skills ask',()=>{
  const {rules}=loadRules({env:{HOME:'/nonexistent',CM_WORKFLOW_HOME:'/nonexistent/.cm'}});
  assert.deepEqual(Object.fromEntries(rules.filter(rule=>rule.invoke).map(rule=>[rule.skill,rule.invoke.mode])),
    {handoff:'direct',wayfinder:'ask','improve-codebase-architecture':'ask'});
});

// ---- keyword-fallback guards (方案-否定句 2026-11-16) ----
// Real misfire: "不要换个会话，继续当前任务" told the model to start handoff (Jev off).
function guarded(t,rules=readJson(defaultRulesPath()).value){
  const f=fixture(t,{rules,local:{judge:false},authorNames:['handoff','wayfinder','improve-codebase-architecture'],
    authorSkills:[['.claude/skills','handoff'],['.claude/skills','wayfinder'],['.claude/skills','improve-codebase-architecture']]});
  let session=0;
  const run=async prompt=>{
    const out=await hook({prompt,session_id:`g${session++}`},{env:f.env,host:'claude',rulesFile:f.rulesFile,now:NOW,
      loadAuthor:async()=>({...(await loadAuthorCheck()),skills:f.authorOptions.skills,license:f.authorOptions.license})});
    const parsed=out?JSON.parse(out):null;
    if(!parsed?.hookSpecificOutput)return null;
    const line=parsed.systemMessage.split('\n')[0];
    const ask=/先问你要不要用 \/(\S+)$/.exec(line);
    return ask?`ask:${ask[1]}`:`direct:${/已让模型用 \/(\S+)$/.exec(line)[1]}`;
  };
  return {...f,run};
}

test('guards: negation, quotes and bare keywords decide direct, ask or nothing for the shipped handoff rule',async t=>{
  const f=guarded(t);
  const cases=[
    ['不要换个会话，继续当前任务',null],
    ['不要继续当前任务，换个会话交接一下','direct:handoff'],
    ['上下文快满了，帮我写个交接','direct:handoff'],
    ['上下文快满了','ask:handoff'],
    ['不用交接，换个会话就行','ask:handoff'],
    ['我们讨论 “换个会话” 这个关键词',null],
    ['`换个会话` 是个关键词',null],
    ['别忘了换个会话前先交接','direct:handoff'],
    ['先别管测试，换个会话交接吧','direct:handoff'],
    ["don't start a new session, keep going",null],
    ['/handoff 下个会话接着做',null],
    ['帮我把这个大改造拆成多个会话','ask:wayfinder'],
    // "handoff" counts as 交接, and English session phrases count as 会话 (user decision 2026-11-17).
    ['上下文快满了，写个 handoff 吧','direct:handoff'],
    ['context window is almost full, write a handoff doc for a fresh session','direct:handoff'],
    ['hand off to a new session','direct:handoff'],
    ["don't hand off, start a new session",'ask:handoff'],
    ['我们讨论 handoff 这个技能',null],
  ];
  const got=[];
  for(const [prompt] of cases)got.push([prompt,await f.run(prompt)]);
  assert.deepEqual(got,cases);
});

test('guards: window edges, case, everyday words with 别, and guards never add a match (review r1)',async t=>{
  const f=guarded(t);
  const cases=[
    ['跟别人换个会话交接','direct:handoff'],
    ['特别是上下文快满了，帮我写交接','direct:handoff'],
    ['你别换个会话，继续',null],
    // Chinese: a hit starting within 4 characters of the negation is masked, from the 5th it is not.
    ['不要啊啊啊上下文快满了',null],
    ['不要啊啊啊啊上下文快满了','ask:handoff'],
    // English: up to 3 words after the negation.
    ["don't a b start a new session",null],
    ["don't a b c start a new session",'ask:handoff'],
    ['no need to start a new session',null],
    ['START A NEW SESSION','ask:handoff'],
    // Masking a pattern's exclusion words must not create a new trigger.
    // A-not-A questions and "why not" are not negations (review r2); plain "not"/"do not" are.
    ['要不要换个会话交接','direct:handoff'],
    ['用不用换个会话交接','direct:handoff'],
    ['想不想换个会话交接','direct:handoff'],
    ['why not start a new session','ask:handoff'],
    ["why don't we start a new session",'ask:handoff'],
    ['只要不要换个会话交接就行',null],
    ['i will not start a new session',null],
    ['do not start a new session',null],
    ['用别名换个会话交接','direct:handoff'],
    ['道别前换个会话交接','direct:handoff'],
    ['不要重构一下，架构太乱了',null],
    ['架构太乱了，我说的不是`重构一下`',null],
  ];
  const got=[];
  for(const [prompt] of cases)got.push([prompt,await f.run(prompt)]);
  assert.deepEqual(got,cases);
});

test('guards: 不需要, 没必要 and won\'t also negate; A-not-A and why-won\'t stay questions (todo from PR #265)',async t=>{
  const f=guarded(t);
  const cases=[
    ['不需要换个会话，继续',null],
    ['没必要换个会话交接',null],
    ["won't start a new session",null],
    ['won’t start a new session',null],
    ['需要换个会话交接','direct:handoff'],
    ['需不需要换个会话交接','direct:handoff'],
    ['有没有必要换个会话交接','direct:handoff'],
    ['不需要的先放着，换个会话交接','direct:handoff'],
    ["why won't we start a new session",'ask:handoff'],
    ["we won't need it, start a new session",'ask:handoff'],
    // review r1: full A-not-A form, won't-questions, a condition ending in 就, and 没有必要.
    ['需要不需要换个会话交接','direct:handoff'],
    ['Won’t you start a new session?','ask:handoff'],
    ["Why exactly won't we start a new session?",'ask:handoff'],
    ['如果不需要测试就换个会话交接','direct:handoff'],
    ['如果不用测试就换个会话交接','direct:handoff'],
    ['没有必要换个会话交接，继续当前任务',null],
    ['有没有必要换个会话交接','direct:handoff'],
    // review r2: 就 ends the negation only after a condition word (如果/要是/假如…) in the same clause.
    ['不要现在就换个会话交接，先把测试跑完',null],
    ['要是不用测试就换个会话交接','direct:handoff'],
    ['如果没问题，不要现在就换个会话交接',null],
    // review r3 todo: single-character 若 is a condition word too; 若干/宛若 are not.
    ['若不用测试就换个会话交接','direct:handoff'],
    ['倘若不需要测试就换个会话交接','direct:handoff'],
    ['前面若干步不要就换个会话交接',null],
    ['宛若无事不要就换个会话交接',null],
    // review r4: a condition already closed by its own 就 does not reach a later 就; a name like 若琳 is no condition.
    ['若测试还没跑完就不要现在就换个会话交接，先继续测试',null],
    ['如果测试没跑完就不要现在就换个会话交接',null],
    ['若琳说不要现在就换个会话交接，先把测试跑完',null],
    ['你若不想测试就换个会话交接','direct:handoff'],
    // review r4b: 就 after a time word (现在就/马上就/立刻就) is "right away", not the consequence.
    ['若不想现在就换个会话交接，那就先继续测试',null],
    ['如果不想马上就换个会话交接，那就先继续测试',null],
    ['要是不用立刻就换个会话交接，就先继续测试',null],
    // review r5: single 这/早 end other words (来这/起早), so they are not time words here.
    ['如果不用来这就换个会话交接，剩下的我远程做','direct:handoff'],
    ['如果不用起早就换个会话交接，下午再继续','direct:handoff'],
    ['若不想今天就换个会话交接，那就先继续测试',null],
    ['如果日志不用放这就换个会话交接，日志我移到归档目录','direct:handoff'],
  ];
  const got=[];
  for(const [prompt] of cases)got.push([prompt,await f.run(prompt)]);
  assert.deepEqual(got,cases);
});

test('guards: what they hold back is logged with rule and reason only, never the text',async t=>{
  const f=guarded(t);
  await f.run('不要换个会话，继续当前任务');
  await f.run('我们讨论 “换个会话” 这个关键词');
  assert.deepEqual(f.log().filter(entry=>entry.event==='suppressed').map(({rule,skill,reason})=>({rule,skill,reason})),[
    {rule:'long-session',skill:'handoff',reason:'negated'},
    {rule:'long-session',skill:'handoff',reason:'quoted'}]);
  assert.doesNotMatch(fs.readFileSync(logFile(f.env),'utf8'),/换个会话|继续当前任务/);
});

test('guards: Chinese single quotes, quotes never span lines, English negation right before Chinese (todo from PR #265)',async t=>{
  const f=guarded(t);
  const cases=[
    ['我们讨论 ‘换个会话’ 这个关键词',null],
    ['他说“先看看\n换个会话交接吧\n后面才是”结尾','direct:handoff'],
    ['「先看看\n换个会话交接吧\n」','direct:handoff'],
    ["don't换个会话，继续当前任务",null],
    ["don’t 换个会话，继续当前任务",null],
    ['Won’t you start a new session?','ask:handoff'],
    // review r1: ’ inside an English word is an apostrophe; any line break ends a quote; a quote never
    // opens twice; English negation glued to Chinese keeps the condition rule.
    ['我们讨论 ‘don’t hand off to a new session’ 这句英文',null],
    ['他说“先看看\r换个会话交接吧\r后面才是”结尾','direct:handoff'],
    ['他说“先看看\u2028换个会话交接吧\u2028后面才是”结尾','direct:handoff'],
    ['这里先留个左引号“，换个会话交接吧，标题用“进度”','direct:handoff'],
    ["如果don't测就换个会话交接",'direct:handoff'],
    // review r2: ‘ and ’ never pair across two other quotes; \r and U+2028/U+2029 end a clause too.
    ['对比『‘ 是左单引号』和「’ 是右单引号，换个会话交接是测试短语」这两段文字',null],
    ['don’t测\u2028换个会话交接','direct:handoff'],
    ['不要测\r换个会话交接','direct:handoff'],
    ['不要测\u2029换个会话交接','direct:handoff'],
  ];
  const got=[];
  for(const [prompt] of cases)got.push([prompt,await f.run(prompt)]);
  assert.deepEqual(got,cases);
});

test('guards: every rule the guards hold back in one message is logged, not just the first (todo from PR #265)',async t=>{
  const f=guarded(t,{version:1,rules:[
    {id:'long-session',skill:'handoff',author:true,keywords:['换个会话'],reason:'写交接',invoke:{mode:'direct',when:'写交接'}},
    {id:'split',skill:'wayfinder',author:true,keywords:['拆会话'],reason:'拆任务',invoke:{mode:'direct',when:'拆任务'}}]});
  assert.equal(await f.run('不要换个会话，也“拆会话”'),null);
  assert.deepEqual(f.log().filter(entry=>entry.event==='suppressed').map(({rule,skill,reason})=>({rule,skill,reason})),[
    {rule:'long-session',skill:'handoff',reason:'negated'},
    {rule:'split',skill:'wayfinder',reason:'quoted'}]);
  // review r1: a rule held back is logged even when another rule in the same message goes ahead.
  assert.equal(await f.run('换个会话交接吧，“拆会话”是另一个选项'),'direct:handoff');
  assert.deepEqual(f.log().filter(entry=>entry.event==='suppressed').slice(2).map(({rule,reason})=>({rule,reason})),[
    {rule:'split',reason:'quoted'}]);
});

test('guards: masking a pattern\'s exclusion words never upgrades ask to direct (review r2)',async t=>{
  const f=guarded(t,{version:1,rules:[{id:'long-session',skill:'handoff',author:true,keywords:['换个会话'],
    patterns:['^(?![\\s\\S]*只是问问)[\\s\\S]*会话'],reason:'写交接',invoke:{mode:'direct',when:'写交接'}}]});
  assert.equal(await f.run('换个会话，不要只是问问'),'ask:handoff');
  assert.equal(await f.run('换个会话吧'),'direct:handoff');
});
