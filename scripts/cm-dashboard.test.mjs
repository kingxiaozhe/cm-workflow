// 看板模板的回归测试：在最小的假页面里真跑它的脚本，不需要浏览器，也不引入依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const html=readFileSync(new URL('../templates/dashboard/dashboard.html',import.meta.url),'utf8');
const script=html.match(/<script>([\s\S]*)<\/script>/)[1];
const EVIL='<img src=x onerror=alert(1)>';

// 只实现看板用到的 DOM 接口；字符串子节点就是文本节点
class El{
  constructor(tag){Object.assign(this,{tag,kids:[],style:{},dataset:{},attrs:{},on:{},className:'',hidden:false})}
  append(...kids){this.kids.push(...kids.map(k=>k instanceof El?k:String(k)))}
  replaceChildren(...kids){this.kids=[];this.append(...kids)}
  insertCell(){const td=new El('td');this.append(td);return td}
  get textContent(){return this.kids.map(k=>k instanceof El?k.textContent:k).join('')}
  set textContent(v){this.kids=[String(v)]}
  setAttribute(k,v){this.attrs[k]=v}
  removeAttribute(k){delete this.attrs[k]}
  addEventListener(type,fn){this.on[type]=fn}
  querySelector(){return this.mark??=new El('span')}
  tags(){return [this.tag,...this.kids.flatMap(k=>k instanceof El?k.tags():[])]}
}

async function open(files){
  const byId=Object.fromEntries([...html.matchAll(/ id="([^"]+)"/g)].map(m=>[m[1],new El('div')]));
  const tbody=new El('tbody');
  const ths=[...html.matchAll(/data-col="(\w+)" data-sortable/g)].map(m=>Object.assign(new El('th'),{dataset:{col:m[1]}}));
  const context=vm.createContext({
    document:{getElementById:id=>byId[id]??null,createElement:tag=>new El(tag),
      querySelector:()=>tbody,querySelectorAll:()=>ths},
    Option:function(text){const o=new El('option');o.append(text);return o},
    fetch:async url=>{const body=files[url.split('?')[0]];return {ok:body!==undefined,text:async()=>body}},
    setInterval(){},
  });
  vm.runInContext(script,context);
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  await settle();
  return {
    byId,files,
    refresh:async()=>{await vm.runInContext('load()',context);await settle()},
    click:id=>byId[id].on.click(),
    sort:col=>ths.find(th=>th.dataset.col===col).on.click(),
    search:value=>byId['metrics-search'].on.input({target:{value}}),
    column:i=>tbody.kids.map(tr=>tr.kids[i].textContent),
  };
}
const HEAD='| 任务 | Feature | 开始 | 结束 | 审查轮 | 拦截 | QA | 人工介入 | 执行方式 |\n| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n';
const metrics=rounds=>HEAD+rounds.map((r,i)=>`| T-${i+1} | 1.demo | 01:00 | 02:00 | ${r} | ${r} | ok | ${r} | js |\n`).join('');
const site=(md,extra={})=>({'./':'<a href="1.demo/">1.demo/</a>','./METRICS.md':md,...extra});

test('看板模板不使用会把字符串当 HTML 解析的接口',()=>{
  const hits=html.split('\n').flatMap((line,i)=>
    /innerHTML|outerHTML|insertAdjacentHTML|createContextualFragment|parseFromString|setHTML|srcdoc|document\.write/.test(line)?[`第 ${i+1} 行: ${line.trim()}`]:[]);
  assert.deepEqual(hits,[],'dashboard.html 显示的是磁盘文件内容，拼成 HTML 会让里面的 < 被当标签执行。'
    +'请改用脚本里的 el(标签, 类名, ...子节点) 建节点，或给 textContent 赋值，再用 replaceChildren 放进页面。');
});

test('各区块把磁盘内容按纯文本显示',async()=>{
  const status={feature:`f${EVIL}`,task:`t${EVIL}`,node:`n${EVIL}`,detail:`d${EVIL}`,at:`a${EVIL}`,state:'paused_for_human'};
  const page=await open({
    './':`<a href="${encodeURIComponent(`1.demo${EVIL}`)}/">x</a>`,
    [`./1.demo${EVIL}/tasks.md`]:`- [x] T-1: 甲\n- [ ] T-2: 乙${EVIL}\n- [ ] T-3: 丙 \`[DROPPED]\`\n`,
    './.cm-status.json':JSON.stringify(status),
    './LESSONS.md':`## 教训${EVIL}\n`,
    './METRICS.md':HEAD+`| T-1 | f${EVIL} | 1 | 2 | 1 | 0 | q${EVIL} | 0 | js |\n`,
  });
  const text=id=>page.byId[id].textContent;
  assert.equal(text('statusline'),`当前: f${EVIL} / t${EVIL} / n${EVIL} · d${EVIL} · a${EVIL}`);
  assert.equal(text('pausebanner'),`⏸ 等待人工介入: d${EVIL}`);
  assert.equal(text('features'),`📂 1.demo${EVIL}1/2 · 50%✅T-1甲▶T-2乙${EVIL}🚫T-3丙`);
  assert.equal(text('lessons'),`教训${EVIL}`);
  assert.deepEqual([page.column(1),page.column(6)],[[`f${EVIL}`],[`q${EVIL}`]]);
  assert.equal(text('metrics-feature'),`全部f${EVIL}`);
  assert.equal(Object.values(page.byId).flatMap(e=>e.tags()).includes('img'),false);
  // 样式靠类名和进度条宽度，改渲染写法时不能丢
  const [head,bar,...tasks]=page.byId.features.kids[0].kids;
  assert.equal(head.className,'fhead');
  assert.equal(bar.kids[0].style.width,'50%');
  assert.deepEqual(tasks.map(t=>t.className),['task done','task current','task dropped']);
});

test('数字列按数值排序，开头不是数字的不论升降都排最后',async()=>{
  const page=await open(site(metrics(['—','10','9','abc','2(自查)','1'])));
  for(const [col,i] of [['rounds',4],['blocked',5],['human',7]]){
    page.sort(col);assert.deepEqual(page.column(i),['1','2(自查)','9','10','—','abc'],`${col} 升序`);
    page.sort(col);assert.deepEqual(page.column(i),['10','9','2(自查)','1','—','abc'],`${col} 降序`);
    page.sort(col);assert.deepEqual(page.column(i),['—','10','9','abc','2(自查)','1'],`${col} 恢复原顺序`);
  }
});

test('刷新时一时没有数据不改页码，空状态说法与原因相符',async()=>{
  const full=metrics(Array(25).fill('1'));
  const page=await open(site(full));
  const info=()=>page.byId['metrics-pageinfo'].textContent,empty=page.byId['metrics-empty'];
  page.click('metrics-next');page.click('metrics-next');
  assert.equal(info(),'第 3 / 3 页 · 共 25 条');
  for(const blank of ['',HEAD]){
    page.files['./METRICS.md']=blank;await page.refresh();
    assert.equal(info(),'第 0 / 0 页 · 共 0 条');
    assert.deepEqual([empty.hidden,empty.textContent],[false,'METRICS.md 里还没有任务记录']);
    assert.deepEqual([page.byId['metrics-prev'].disabled,page.byId['metrics-next'].disabled],[true,true]);
    page.files['./METRICS.md']=full;await page.refresh();
    assert.equal(info(),'第 3 / 3 页 · 共 25 条');
    assert.equal(empty.hidden,true);
  }
  page.files['./METRICS.md']=metrics(Array(15).fill('1'));await page.refresh();
  assert.equal(info(),'第 2 / 2 页 · 共 15 条');
  page.search('不存在');
  assert.deepEqual([empty.hidden,empty.textContent],[false,'没有符合条件的记录']);
});
