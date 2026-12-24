// 在途外部审查（宿主中途退出、审查结果没进存档）放弃前的进程核对。2026-12-14 Wue 实例：
// 操作员停掉驾驶员时 Claude 审查刚派出，存档只有 registered/started，没有 pid 可查进程组，
// 运行永远停在 unknown。审查 worker 以 detached 启动，自己是进程组组长；它没记 pid，
// 只能按进程表找带 CM 审查专用参数的进程：一个都没有才算「已退出」。
// 进程表读不了、平台不支持、输出异常一律返回 unknown，不放行（fail closed）。
// 边界：审查命令关闭了全部工具与 MCP（--tools '' 与空 mcpServers），正常不派生子进程；
// 组长已退、组员残留且命令行不带这些参数的情况，本核对看不到。
import {spawnSync} from 'node:child_process';

// claudeBaseArgs + claudeReviewArgs 一起出现的参数，普通 Claude 会话不会同时带上。
// 只认 Claude 审查；Codex 审查 worker 不在这次放行范围内。
export const CLAUDE_REVIEW_SIGNATURE=Object.freeze(['--no-session-persistence','--disable-slash-commands',
  '--strict-mcp-config','--json-schema','stream-json']);

// v2 运行的 advance 自动作废在途审查时写进存档的固定原因（task-runner#autoAbandonReview）。
export const AUTO_ABANDON_REASON='auto: 宿主在审查途中退出；进程表未见 CM 审查进程，自动作废这次无结果的审查调用';

// 只有宿主被杀时，审查进程自成一组、会再活一会儿（2026-12-24 Wue 副本实跑：约 20 秒后自己退出）。
// advance 自己等它退出再作废重派，不让人掐时间重试。上限按 Wue 137 次真实审查定：九成在 197 秒内。
// 不冻结成常量，只为让测试缩短等待。
export const REVIEW_EXIT_WAIT={limitMs:300000,pollMs:3000};

// 返回 {status:'none'|'present'|'unknown', matches}
export function scanClaudeReviewProcesses({platform=process.platform,run=spawnSync,self=process.pid}={}){
  if(platform==='win32')return {status:'unknown',matches:0};
  let result;
  try{
    result=run('ps',['-axww','-o','pid=,command='],{encoding:'utf8',timeout:10000,
      env:{...process.env,LC_ALL:'C',LANG:'C'},maxBuffer:64*1024*1024});
  }catch{return {status:'unknown',matches:0};}
  if(result?.error||result?.status!==0||typeof result.stdout!=='string')return {status:'unknown',matches:0};
  const lines=result.stdout.split('\n').map(line=>line.trim()).filter(Boolean);
  // 进程表至少有本进程自己；读到空表说明输出不可信。
  if(!lines.length)return {status:'unknown',matches:0};
  let matches=0;
  for(const line of lines){
    const match=/^(\d+)\s+(.*)$/.exec(line);
    if(!match)return {status:'unknown',matches:0};
    if(Number(match[1])===self)continue;
    if(CLAUDE_REVIEW_SIGNATURE.every(token=>match[2].includes(token)))matches++;
  }
  return {status:matches?'present':'none',matches};
}
