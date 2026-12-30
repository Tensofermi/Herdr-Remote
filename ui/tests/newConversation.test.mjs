import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConversationChanges, isNewCommand } from '../direct/newConversation.ts';

const a = { agent:'codex', terminal_id:'term', pane_id:'panel', agent_status:'idle',
  processBinding:'proc', binding:'session-A', sessionId:'a' };
const blank = { ...a, binding:'proc', sessionId:null };
const b = { ...a, binding:'session-B', sessionId:'b' };
const key = p => p.terminal_id;
function setup() {
  const state = new ConversationChanges();
  const row = p => state.reconcile([p],key)[0];
  row(a);
  const sent = p => state.sent(key(p),p,7);
  return {state,row,sent};
}

test('only a submitted /new in an assistant composer starts a transition', () => {
  for (const agent of ['codex','claude','agy']) {
    assert(isNewCommand({...a,agent},' /new\n',true));
    assert(!isNewCommand({...a,agent},'/new',false));
  }
  assert(!isNewCommand({...a,agent:null},'/new',true));
  for (const text of ['/new foo','/newer','a\n/new','/resume','/clear']) assert(!isNewCommand(a,text,true));
});

test('a process-only downgrade cannot recover a prior draft or forge a first prompt', () => {
  const {row} = setup();
  const downgrade = row({...blank,firstPrompt:'untrusted',fresh:true});
  assert(!downgrade.binding && !downgrade.firstPrompt && !downgrade.fresh);
  assert.equal(row(a).binding,a.binding);
});

test('acknowledged /new gives one separate first prompt and waits for the next strong session', () => {
  const {row,sent} = setup();
  sent(a);
  assert(!row(a).binding);
  assert(!row({...blank,binding:null,processBinding:null}).binding);
  const first = row(blank);
  assert(first.firstPrompt && first.fresh && !first.can_close);
  assert.equal(first.binding,blank.processBinding);
  assert.equal(row(blank).firstPrompt,first.firstPrompt);
  sent(first);
  assert(!row(blank).binding);
  assert(!row(a).binding);
  assert(row(b).fresh);
  assert.equal(row(b).binding,b.binding);
  assert(!row(blank).binding);
  sent(b);
  assert.notEqual(row(blank).firstPrompt,first.firstPrompt);
});

test('reconnect, process replacement, another agent or loss of identity invalidates the prompt', () => {
  for (const other of [null,{...blank,processBinding:'other',binding:'other'},
    {...blank,agent:'agy'}, {...blank,binding:null}, {...blank,agent_status:'blocked'}]) {
    const {state,row,sent} = setup();
    sent(a);
    const first = row(blank);
    assert(first.firstPrompt);
    if (other) assert(!row(other).firstPrompt);
    else state.cancel();
    assert(!row(blank).binding);
    sent(first);
    assert(!row(blank).binding);
  }
});

test('a delayed or ambiguous reset cannot synthesize an authorization', () => {
  const {state,row,sent} = setup();
  sent(a);
  for (const delta of [{agent_status:'working'},{agent_status:null},{identityReason:'uncertain'},{launchState:'opening'}])
    assert(!row({...blank,...delta}).binding);
  const old = Date.now;
  try {
    Date.now = () => old()+15000;
    assert(!row(blank).binding);
    const unchanged=row(a);
    assert(unchanged.previousConfirmed && !unchanged.binding);
  } finally { Date.now=old; }
  state.cancel();
  assert.equal(row(a).binding,a.binding);
});
