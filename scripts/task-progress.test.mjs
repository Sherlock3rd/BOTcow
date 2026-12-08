import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {updateProgress,readProgress,progressCard} from './task-progress.mjs';

const event={message_id:'om_task',sender_id:'owner',sender_type:'user',chat_id:'dm',chat_type:'p2p',message_type:'text'};
const config={profile:'test',bot_open_id:'bot',allowed_sender_ids:['owner'],allowed_chat_types:['p2p'],allowed_message_types:['text'],task_progress:{enabled:true}};
function fixture(t){
  const runtime=mkdtempSync(join(tmpdir(),'botcow-progress-'));t.after(()=>rmSync(runtime,{recursive:true,force:true}));
  writeFileSync(join(runtime,'message-modes.ndjson'),JSON.stringify({message_id:event.message_id,mode:'task'})+'\n');
  let card,sends=0,patches=0,bad=false,fail=false;
  const im=(cmd,args)=>{
    if(cmd==='+messages-reply'){sends++;card=JSON.parse(args[args.indexOf('--content')+1]);return {message_id:'om_card',chat_id:'dm'};}
    if(cmd==='patch-card'){patches++;card=args[1];if(fail)throw Error('network_after_update');return {};}
    return {messages:[{message_id:'om_card',chat_id:bad?'foreign':'dm',reply_to:event.message_id,msg_type:'interactive',sender:{open_bot_id:'bot'},content:[card.header.subtitle.content,card.body.elements[0].columns[0].elements[0].content,...Object.values(readProgress(runtime,event.message_id)?.parts??{})].join('\n')}]};
  };
  const call=(stage,extra={})=>updateProgress(runtime,event,config,{stage,...extra},im,100000);
  return {runtime,call,im,counts:()=>({sends,patches}),bad:v=>bad=v,fail:v=>fail=v};
}
test('one card survives queued, running, results, completion and late progress',t=>{
  const f=fixture(t);f.call('queued');f.call('running');f.call('verifying',{part:'result',text:'已完成指定修改'});f.call('completed');
  f.call('running');assert.equal(f.counts().sends,1);assert.equal(readProgress(f.runtime,event.message_id).stage,'completed');
  assert.equal(readProgress(f.runtime,event.message_id).parts.result,'已完成指定修改');
});
test('uncertain patch retries the same message; no resend and no premature success',t=>{
  const f=fixture(t);f.call('queued');f.fail(true);assert.throws(()=>f.call('verifying',{part:'r',text:'结果'}),/network/);
  assert.equal(readProgress(f.runtime,event.message_id).verified,false);f.fail(false);f.call('verifying',{part:'r',text:'结果'});
  assert.equal(f.counts().sends,1);assert.equal(readProgress(f.runtime,event.message_id).verified,true);
});
test('chat, foreign card, missing result and changed result fail closed',t=>{
  const f=fixture(t);f.call('queued');assert.throws(()=>f.call('completed'),/result_required/);
  f.bad(true);assert.throws(()=>f.call('running'),/identity/);assert.equal(f.counts().patches,0);f.bad(false);
  f.call('verifying',{part:'r',text:'first'});assert.throws(()=>f.call('verifying',{part:'r',text:'second'}),/result_changed/);
  writeFileSync(join(f.runtime,'message-modes.ndjson'),JSON.stringify({message_id:event.message_id,mode:'chat'})+'\n');
  assert.deepEqual(f.call('running'),{skipped:true});
});
test('timeout stays terminal and preserves partial results',t=>{
  const f=fixture(t);f.call('verifying',{part:'r',text:'只完成预检，尚未提交'});f.call('timed_out',{detail:'已停止执行'});f.call('running');
  const s=readProgress(f.runtime,event.message_id);assert.equal(s.stage,'timed_out');assert.ok(JSON.stringify(progressCard(s)).includes('尚未提交'));
});

test('scoped task text updates the same card and honours the memory epoch',async t=>{
  const {scopedReply}=await import('./scoped-reply.mjs');
  const {buildContext}=await import('./context-builder.mjs');
  const f=fixture(t),cfg={...config,memory:{enabled:true,task_isolation:true}};
  const context=buildContext(f.runtime,{...event,content:'完成本次修改'},cfg);
  f.call('queued');
  const spec={part:'result',epoch:context.scope_epoch,type:'text',content:'指定修改已完成'};
  const result=scopedReply(f.runtime,event,cfg,spec,f.im);
  assert.equal(result.reply_id,'om_card');assert.equal(f.counts().sends,1);
  assert.throws(()=>scopedReply(f.runtime,event,cfg,{...spec,epoch:spec.epoch+1},f.im));
  f.call('completed');assert.equal(scopedReply(f.runtime,event,cfg,spec,f.im).reply_id,'om_card');
});
