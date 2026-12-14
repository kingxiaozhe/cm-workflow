// 在途 Claude 审查放弃前的进程表核对：只有确定一个 CM 审查进程都没有才返回 none，其余一律 unknown 或 present。
import test from 'node:test';
import assert from 'node:assert/strict';
import {scanClaudeReviewProcesses,CLAUDE_REVIEW_SIGNATURE} from '../runtime/js/cm-ai/review-process-scan.mjs';
const ps=(stdout,extra={})=>()=>({status:0,stdout,...extra});
const review=`claude --print --output-format stream-json ${CLAUDE_REVIEW_SIGNATURE.join(' ')} --model x`;
test('进程表里有带 CM 审查参数的 Claude 进程时报 present',()=>{
  assert.deepEqual(scanClaudeReviewProcesses({platform:'darwin',self:1,run:ps(`  1 node host\n 42 ${review}\n`)}),{status:'present',matches:1});
});
test('只有普通 Claude 会话、或参数不全时报 none',()=>{
  const partial=`claude --print --no-session-persistence --json-schema {}`;
  assert.deepEqual(scanClaudeReviewProcesses({platform:'darwin',self:1,run:ps(`  1 node\n 7 claude\n 8 ${partial}\n`)}),{status:'none',matches:0});
});
test('本进程自己不算',()=>{
  assert.equal(scanClaudeReviewProcesses({platform:'darwin',self:42,run:ps(` 42 ${review}\n`)}).status,'none');
});
test('读不了、退出码非零、输出为空或格式不对、Windows 一律 unknown',()=>{
  for(const run of [()=>{throw new Error('x');},ps('',{status:1}),ps(''),ps('garbage line\n'),()=>({error:new Error('x')})])
    assert.equal(scanClaudeReviewProcesses({platform:'darwin',self:1,run}).status,'unknown');
  assert.equal(scanClaudeReviewProcesses({platform:'win32',run:ps(' 1 x\n')}).status,'unknown');
});
test('真实进程表能读（本机实跑）',()=>{
  assert.notEqual(scanClaudeReviewProcesses().status,'unknown');
});
