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
  get childNodes(){return this.kids}
  cloneNode(deep=false){
    const copy=Object.assign(new El(this.tag),{className:this.className,style:{...this.style},attrs:{...this.attrs}});
    if(deep)copy.append(...this.kids.map(k=>k instanceof El?k.cloneNode(true):k));
    return copy;
  }
  isEqualNode(o){return JSON.stringify(this.shape())===JSON.stringify(o.shape())}
  shape(){return [this.tag,this.className,this.style,this.attrs,this.kids.map(k=>k instanceof El?k.shape():k)]}
  get textContent(){return this.kids.map(k=>k instanceof El?k.textContent:k).join('')}
  set textContent(v){this.kids=[String(v)]}
  setAttribute(k,v){this.attrs[k]=v}
  removeAttribute(k){delete this.attrs[k]}
  addEventListener(type,fn){this.on[type]=fn}
  querySelector(){return this.mark??=new El('span')}
  tags(){return [this.tag,...this.kids.flatMap(k=>k instanceof El?k.tags():[])]}
}

// files 的值：字符串是文件内容，没有这一项是 404，数字是其他失败状态码，Error 是网络错误
async function open(files){
  const byId=Object.fromEntries([...html.matchAll(/ id="([^"]+)"/g)].map(m=>[m[1],new El('div')]));
  const tbody=new El('tbody');
  const ths=[...html.matchAll(/data-col="(\w+)" data-sortable/g)].map(m=>Object.assign(new El('th'),{dataset:{col:m[1]}}));
  const context=vm.createContext({
    document:{getElementById:id=>byId[id]??null,createElement:tag=>new El(tag),
      querySelector:()=>tbody,querySelectorAll:()=>ths},
    Option:function(text){const o=new El('option');o.append(text);return o},
    fetch:async url=>{
      const body=files[url.split('?')[0]];
      if(body instanceof Error)throw body;
      const ok=typeof body==='string';
      return {ok,status:ok?200:body??404,text:async()=>body};
    },
    setInterval(){},
  });
  vm.runInContext(script,context);
  const settle=()=>new Promise(resolve=>setImmediate(resolve));
  await settle();
  return {
    byId,files,
    refresh:async()=>{await vm.runInContext('load()',context);await settle()},
    renderStatus:()=>vm.runInContext('renderStatus()',context),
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

test('状态文件能解析但不是对象时，和坏 JSON 一样保留上次显示，其他区块照常刷新',async()=>{
  const good=JSON.stringify({feature:'1.demo',task:'T-1',node:'N3',detail:'编码',at:'01:00',state:'running'});
  const page=await open(site(metrics(['1']),{'./.cm-status.json':good}));
  const shown=()=>['statusline','nodes'].map(id=>page.byId[id].textContent).concat(page.byId.pipeline.style.display);
  const before=shown();
  assert.equal(before[0],'当前: 1.demo / T-1 / N3 · 编码 · 01:00');
  for(const [i,raw] of ['{坏的','null','123','"x"','[]','[{"node":"N1"}]','true','false'].entries()){
    page.files['./.cm-status.json']=raw;
    page.files['./LESSONS.md']=`## 第 ${i} 条\n`;
    // load() 不等 renderStatus()，它抛错不会让 refresh() 失败，所以单独等它的结果
    await assert.doesNotReject(page.renderStatus(),`状态文件内容为 ${raw}`);
    await page.refresh();
    assert.deepEqual(shown(),before,`状态文件内容为 ${raw}`);
    assert.equal(page.byId.lessons.textContent,`第 ${i} 条`);
  }
});

test('内容没变的刷新不动各区块的节点，内容变了照常更新',async()=>{
  const status=detail=>JSON.stringify({feature:'1.demo',task:'T-2',node:'N4',detail,at:'01:00',state:'paused_for_human'});
  const page=await open(site(metrics(['1']),{
    './.cm-status.json':status('等确认'),
    './1.demo/tasks.md':'- [x] T-1: 甲\n- [ ] T-2: 乙\n',
    './LESSONS.md':'## 教训一\n',
  }));
  // 任何一次写入都会换掉假节点的 kids 数组，所以比较数组本身就能看出有没有动过
  const ids=['statusline','nodes','pausebanner','features','lessons','tiles'];
  const kids=()=>ids.map(id=>page.byId[id].kids);
  const touched=before=>ids.filter((id,i)=>page.byId[id].kids!==before[i]);
  let before=kids();
  await page.refresh();
  assert.deepEqual(touched(before),[],'内容没变却重画了，用户选中的文字会被清掉；请用 setKids 或 setText 写入');

  page.files['./.cm-status.json']=status('等拍板');await page.refresh();
  assert.deepEqual(touched(before),['statusline','pausebanner']);
  assert.equal(page.byId.pausebanner.textContent,'⏸ 等待人工介入: 等拍板');
  page.files['./.cm-status.json']=status('等拍板').replace('N4','N5');before=kids();await page.refresh();
  assert.deepEqual(touched(before),['statusline','nodes']); // 节点条只有类名变
  page.files['./1.demo/tasks.md']='- [x] T-1: 甲\n- [x] T-2: 乙\n';before=kids();await page.refresh();
  assert.deepEqual(touched(before),['features','tiles']);
  assert.match(page.byId.features.textContent,/2\/2 · 100%/);
  page.files['./LESSONS.md']='## 教训二\n';before=kids();await page.refresh();
  assert.deepEqual(touched(before),['lessons']);
  assert.equal(page.byId.lessons.textContent,'教训二');
});

test('METRICS.md 被删除后回到初始提示并保留用户状态，其他读取失败不动度量区',async()=>{
  const full=metrics(Array.from({length:25},(_,i)=>String(i)));
  const page=await open(site(full));
  const hidden=()=>['metrics-none','metrics-ui'].map(id=>page.byId[id].hidden);
  const view=()=>[page.byId['metrics-pageinfo'].textContent,page.column(4)];
  page.search('ok');
  page.sort('rounds');page.sort('rounds');
  page.click('metrics-next');page.click('metrics-next');
  const before=view();
  assert.deepEqual(before,['第 3 / 3 页 · 共 25 条',['4','3','2','1','0']]);

  for(const failure of [500,503,new Error('断网')]){
    page.files['./METRICS.md']=failure;await page.refresh();
    assert.deepEqual([hidden(),view()],[[true,false],before],`读取失败: ${failure}`);
  }
  delete page.files['./METRICS.md'];await page.refresh();
  assert.deepEqual(hidden(),[false,true]);
  page.files['./METRICS.md']=503;await page.refresh();
  assert.deepEqual(hidden(),[false,true]);
  page.files['./METRICS.md']=full;await page.refresh();
  assert.deepEqual([hidden(),view()],[[true,false],before]);

  const pick=value=>page.byId['metrics-feature'].on.change({target:{value}});
  pick('别的');
  delete page.files['./METRICS.md'];await page.refresh();
  page.files['./METRICS.md']=full;await page.refresh();
  assert.equal(view()[0],'第 0 / 0 页 · 共 0 条','Feature 筛选仍在生效');
  pick('');page.click('metrics-next');page.click('metrics-next');
  assert.deepEqual(view(),before);

  delete page.files['./METRICS.md'];await page.refresh();
  page.files['./METRICS.md']=metrics(Array(15).fill('1'));await page.refresh();
  assert.equal(view()[0],'第 2 / 2 页 · 共 15 条');
  page.search('不存在');
  delete page.files['./METRICS.md'];await page.refresh();
  page.files['./METRICS.md']=full;await page.refresh();
  assert.equal(view()[0],'第 0 / 0 页 · 共 0 条','搜索词仍在生效');
});
