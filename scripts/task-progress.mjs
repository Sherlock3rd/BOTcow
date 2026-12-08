import {readFileSync,writeFileSync,existsSync,mkdirSync,openSync,closeSync,rmSync,renameSync} from 'node:fs';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {modeRecords} from './bridge-mode.mjs';
import {eligibleMessage,isOwnerSender} from './bridge-eligibility.mjs';

const labels={queued:'已收到',running:'处理中',verifying:'结果待验收',completed:'已完成',failed:'未完成',cancelled:'已停止',timed_out:'已超时',blocked:'等待处理'};
const terminal=new Set(['completed','failed','cancelled','timed_out','blocked']);
const hash=s=>createHash('sha256').update(s).digest('hex');
export const progressEnabled=config=>config.task_progress?.enabled===true;
export const progressPath=(runtime,id)=>join(runtime,'task-progress',hash(id)+'.json');
export function readProgress(runtime,id){const p=progressPath(runtime,id);return existsSync(p)?JSON.parse(readFileSync(p,'utf8')):null;}
const save=(path,value)=>{const tmp=path+'.'+process.pid+'.tmp';writeFileSync(tmp,JSON.stringify(value));renameSync(tmp,path);};

export function progressCard(state,now=Date.now()) {
  const status=labels[state.stage],color=state.stage==='completed'?'green':terminal.has(state.stage)?'orange':'blue';
  const seconds=Math.max(0,Math.floor(((state.ended_at?Date.parse(state.ended_at):now)-Date.parse(state.started_at))/1000));
  const elapsed=seconds<60?`${seconds} 秒`:`${Math.floor(seconds/60)} 分 ${seconds%60} 秒`;
  const results=Object.values(state.parts??{}).join('\n\n');
  const detail=state.detail??(state.stage==='queued'?'已接收需求，等待开始。':state.stage==='running'?'正在执行，尚未获得最终结果。':state.stage==='verifying'?'结果已返回，正在完成验收。':'本次处理已结束。');
  return {schema:'2.0',config:{update_multi:true,width_mode:'default',summary:{content:`${status} · ${detail}`}},
    header:{title:{tag:'plain_text',content:'需求处理'},subtitle:{tag:'plain_text',content:`${status} · 已用 ${elapsed}`},template:color,
      text_tag_list:[{tag:'text_tag',text:{tag:'plain_text',content:status},color}]},
    body:{direction:'vertical',vertical_spacing:'12px',elements:[
      {tag:'column_set',flex_mode:'none',background_style:color+'-50',columns:[{tag:'column',width:'weighted',weight:1,padding:'12px',elements:[{tag:'markdown',content:`**${status}**\n${detail}`}]}]},
      {tag:'markdown',content:results||'结果会更新在这张卡片中。'},
      {tag:'markdown',text_size:'notation',content:state.stage==='completed'?'结果已回读核验。':terminal.has(state.stage)?'本次处理已结束；已有外部操作不会自动撤销。':'需要停止时发送“停止当前任务”；群内请 @ 我。'}]}};
}

// The IM adapter uses a private operation for PATCH, so callers never build shell commands.
export function progressIm(root,config){
  const cli=process.env.LARK_CLI_EXE??join(process.env.APPDATA,'npm/node_modules/@larksuite/cli/bin/lark-cli.exe');
  return (cmd,args)=>{
    const argv=cmd==='patch-card'?['api','PATCH',`/open-apis/im/v1/messages/${args[0]}`,'--data',JSON.stringify({content:JSON.stringify(args[1])})]:['im',cmd,...args];
    const r=JSON.parse(execFileSync(cli,[...argv,'--profile',config.profile,'--as','bot','--format','json'],{cwd:root,windowsHide:true,timeout:15000,encoding:'utf8',env:{...process.env,LARKSUITE_CLI_NO_UPDATE_NOTIFIER:'1',LARKSUITE_CLI_NO_SKILLS_NOTIFIER:'1'}}));
    if(r.ok!==true)throw Error('progress_im_failed');return r.data;
  };
}

export function updateProgress(runtime,event,config,change,im,now=Date.now()) {
  if(!progressEnabled(config))return {skipped:true};
  if(!eligibleMessage(event,config)||!isOwnerSender(event,config)||modeRecords(runtime).get(event.message_id)?.mode!=='task')return {skipped:true};
  if(!labels[change.stage])throw Error('invalid_progress_stage');
  const path=progressPath(runtime,event.message_id);mkdirSync(join(runtime,'task-progress'),{recursive:true});
  const lock=path+'.lock';let fd;
  try{fd=openSync(lock,'wx');}catch(e){
    if(e.code!=='EEXIST')throw e;
    const pid=Number(readFileSync(lock,'utf8'));let alive=true;try{process.kill(pid,0);}catch(err){if(err.code==='ESRCH')alive=false;}
    if(alive||!Number.isInteger(pid)||pid<=0)throw Error('progress_busy');
    rmSync(lock);fd=openSync(lock,'wx');
  }
  writeFileSync(fd,String(process.pid));
  try{
    const previous=readProgress(runtime,event.message_id);
    if(previous?.chat_id&&previous.chat_id!==event.chat_id)throw Error('progress_scope_mismatch');
    if(terminal.has(previous?.stage)){
      if(change.part&&previous.parts?.[change.part]!==change.text)throw Error('progress_already_terminal');
      if(previous.verified)return {reply_id:previous.reply_id,terminal:true};
      // A stale timer must reconcile an uncertain final update, never revert it.
      change={stage:previous.stage,detail:previous.detail};
    }
    let next={...(previous??{message_id:event.message_id,chat_id:event.chat_id,started_at:new Date(now).toISOString(),parts:{}}),stage:change.stage,verified:false};
    if(change.part){
      if(!/^[a-zA-Z0-9_-]{1,40}$/.test(change.part)||typeof change.text!=='string'||!change.text.trim())throw Error('invalid_progress_result');
      if(next.parts[change.part]&&next.parts[change.part]!==change.text)throw Error('progress_result_changed');
      next.parts={...next.parts,[change.part]:change.text};
    }
    if(previous?.stage==='verifying'&&['queued','running'].includes(change.stage))next.stage='verifying';
    if(previous?.stage==='running'&&change.stage==='queued')next.stage='running';
    if(change.detail!==undefined)next.detail=change.detail;else delete next.detail;
    if(next.stage==='completed'&&!Object.keys(next.parts).length)throw Error('progress_result_required');
    if(terminal.has(next.stage))next.ended_at=new Date(now).toISOString();
    const card=progressCard(next,now),fingerprint=hash(JSON.stringify(card));
    if(Buffer.byteLength(JSON.stringify(card))>27000)throw Error('progress_card_too_large_use_attachment');
    const read=id=>im('+messages-mget',['--message-ids',id,'--no-reactions']).messages?.find(r=>r.message_id===id);
    const checkIdentity=reply=>{if(!reply||reply.deleted||reply.chat_id!==event.chat_id||reply.reply_to!==event.message_id||reply.msg_type!=='interactive'||reply.sender?.open_bot_id!==config.bot_open_id)throw Error('progress_identity_mismatch');};
    if(!next.reply_id){
      if(previous?.sending)throw Error('progress_send_uncertain_reconcile_required');
      save(path,{...next,sending:true,card});
      const sent=im('+messages-reply',['--message-id',event.message_id,'--msg-type','interactive','--content',JSON.stringify(card),'--idempotency-key','progress-'+hash(event.message_id).slice(0,32)]);
      if(!sent.message_id||sent.chat_id!==event.chat_id)throw Error('progress_send_receipt_mismatch');
      next.reply_id=sent.message_id;next.sending=false;save(path,{...next,card});
    }else{
      checkIdentity(read(next.reply_id));
      if(previous?.fingerprint!==fingerprint||!previous.verified){
        save(path,{...next,card});
        im('patch-card',[next.reply_id,card]);
      }
    }
    const reply=read(next.reply_id);checkIdentity(reply);
    const body=typeof reply.content==='string'?reply.content:JSON.stringify(reply.content);
    // Readback may be CLI-rendered text; check state and every result part, not JSON formatting.
    if(!body.includes(card.header.subtitle.content)||(next.detail&&!body.includes(next.detail))||Object.values(next.parts).some(text=>!body.includes(text)))throw Error('progress_content_mismatch');
    save(path,{...next,card,fingerprint,verified:true,updated_at:new Date(now).toISOString()});
    return {reply_id:next.reply_id,reply,verification:'reply_verified'};
  }finally{closeSync(fd);rmSync(lock,{force:true});}
}
