import test from 'node:test';
import {batchFixture} from './cm-ai-batch-run-fixture.mjs';
import {withFreshCompletionChecks} from './fixtures/fresh-completion-checks.mjs';

for(const mode of ['parallel','parallel-retry','parallel-conflict','parallel-resume','parallel-old-merge'])
test(`parallel batch runs real isolated members: ${mode}`,()=>batchFixture(mode));
test('parallel members keep the established number of actual project checks',
  ()=>batchFixture('parallel',{mergeChecks:'count'}));
test('A4 parallel member retries changed completion checks in its original run',()=>withFreshCompletionChecks(()=>batchFixture('parallel-completion-retry')));
test('D1 parallel member retries failed develop checks before review',()=>batchFixture('parallel-develop-check-retry'));
// Worktree for every task: a chain that cannot pair still develops each task before the
// last alone in its own worktree, merges it back in order and removes worktree and branch.
test('one-member groups develop in their own worktree, merge back in order and clean up',()=>batchFixture('worktree-each'));
// Map ticket 04: a one-member group used to add the main checkout as the second
// assignment of the parallel-write guard, which requires a branch, so a detached main
// checkout stopped every new batch although nothing writes there concurrently.
test('one-member groups run when the main checkout is on a detached HEAD',()=>batchFixture('worktree-each',{detachedMain:true}));
// A one-member group keeps the fixed N6 checkpoints: a registered path its change hits
// triggers QA at once, in its worktree, and only a passing QA lets it merge.
test('a one-member group runs its triggered QA in its worktree before merging',()=>batchFixture('worktree-each-qa'));
test('a one-member group whose own QA fails is not merged and the batch stops',()=>batchFixture('worktree-each-qa',{qaFail:true}));
// Review r4: the effective configuration is compared after the worktree exists, before any
// develop dispatch: a checkout filter, or a second config file hidden in the main checkout.
test('a one-member group whose worktree loads another configuration stops before developing (checkout filter)',
  ()=>batchFixture('worktree-each',{configDivergence:'smudge'}));
test('a one-member group whose worktree loads another configuration stops before developing (two config files)',
  ()=>batchFixture('worktree-each',{configDivergence:'two-files'}));
// Review r5/r6: the batch never deletes a diverged worktree; a manual cleanup interrupted
// halfway resumes.
test('a diverged one-member worktree holding operator edits is kept, not deleted',
  ()=>batchFixture('worktree-each',{configDivergence:'smudge',cleanup:'user-edits'}));
test('a branch left by an interrupted cleanup is deleted safely and the same batch goes on',
  ()=>batchFixture('worktree-each',{configDivergence:'smudge',cleanup:'interrupted'}));
test('a leftover member branch with its own commit stops the batch and is kept',
  ()=>batchFixture('worktree-each',{configDivergence:'smudge',cleanup:'unique-commit'}));
test('a diverged one-member worktree with a change hidden by assume-unchanged is kept',
  ()=>batchFixture('worktree-each',{configDivergence:'smudge',cleanup:'hidden'}));

test('a new batch keeps both tasks open after the first merge conflicts',()=>batchFixture('parallel-new-conflict'));
test('a new batch marks only the first member if the second merge check fails',
  ()=>batchFixture('parallel-post-merge-failed',{mergeChecks:'fail-second'}));
test('a new batch stops before merging when N5 preflight fails',()=>batchFixture('parallel-preflight-failed'));
for(const phase of ['batch_member_sealing','batch_merge_started','git-merged','batch_merge_verified'])
  test(`a new batch resumes at ${phase} without a second merge or development`,
    ()=>batchFixture('parallel',{integrationCrash:phase,...(phase==='git-merged'?{mergeChecks:'pass'}:{})}));
for(const drift of ['head','member','config','forged'])
  test(`a new batch refuses ${drift} drift or unverifiable completion evidence`,
    ()=>batchFixture('parallel',{integrationCrash:'batch_merge_started',drift}));
test('a new batch verifies a staged Git merge and restores its temporary attributes on resume',
  ()=>batchFixture('parallel',{integrationCrash:'batch_merge_started',pendingMerge:true}));
test('a new batch keeps both reviewed Learning entries through the AGENTS.md union merge',
  ()=>batchFixture('parallel',{learningUnion:true}));
test('a new batch finishes the interrupted native task-commit plan on the verified merge',
  ()=>batchFixture('parallel',{interruptedComplete:'commit'}));
// The interrupted check is the final serial task's completion check; reuse would skip it.
test('a new batch requires the original recovery grant for an interrupted completion check',
  ()=>withFreshCompletionChecks(()=>batchFixture('parallel',{interruptedComplete:'check'})));
