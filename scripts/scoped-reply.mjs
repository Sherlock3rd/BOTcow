import { readFileSync,existsSync,writeFileSync,mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname,join,resolve,relative,isAbsolute } from "node:path";
import { fileURLToPath,pathToFileURL } from "node:url";
import { memoryScope,digest } from "./memory-policy.mjs";
import { withScopeLock } from "./memory-management.mjs";
import { verifyContextEpoch,recordVerifiedReply,projectRecord } from "./context-builder.mjs";
import {progressEnabled,updateProgress,readProgress} from './task-progress.mjs';
import {modeRecords} from './bridge-mode.mjs';
import {readActive,readStop,taskWasStopped} from './task-control.mjs';

// Read current local targets at send time; never put these identifiers in errors.
export function assertGroupSchedulePrivacy(event,spec,workflowPath=join(dirname(fileURLToPath(import.meta.url)),"../config/assistant-workflows.json")) {
  if(event.chat_type!=="group") return;
  let scheduling;
  try {scheduling=JSON.parse(readFileSync(workflowPath,"utf8")).scheduling;}
  catch {throw new Error("group_privacy_config_unavailable");}
  if(!scheduling||typeof scheduling!=="object") throw new Error("group_privacy_config_unavailable");
  let payload=JSON.stringify(spec);
  try {payload=decodeURIComponent(payload);} catch { /* scan literal payload too */ }
  const targets=[scheduling.url,scheduling.base_token,scheduling.table_id,scheduling.view_id]
    .filter(value=>typeof value==="string"&&value.length>=8);
  if(targets.some(value=>payload.includes(value))) throw new Error("private_schedule_not_allowed_in_group");
}

export function scopedReply(runtime,event,config,spec,im) {
  memoryScope(event,config);
  assertGroupSchedulePrivacy(event,spec);
  if(!/^[a-zA-Z0-9_-]{1,40}$/.test(spec.part??"")||!Number.isInteger(spec.epoch)||
    !["text","interactive","file","image","post"].includes(spec.type)) throw new Error("invalid_reply_spec");
  if(spec.type==="text" ? typeof spec.content!=="string" : !spec.content||typeof spec.content!=="object") throw new Error("invalid_reply_content");
  if(spec.type!=="text"&&!spec.expected_text?.length&&!spec.expected_key) throw new Error("reply_evidence_required");
  const key=digest(event.message_id+":"+spec.part),dir=join(runtime,"scoped-replies"),path=join(dir,key+".json");
  mkdirSync(dir,{recursive:true});
  return withScopeLock(runtime,event,config,()=>{
    let receipt=existsSync(path)?JSON.parse(readFileSync(path,"utf8")):null;
    if(progressEnabled(config)&&spec.type==="text"&&modeRecords(runtime).get(event.message_id)?.mode==="task") {
      const active=readActive(runtime);
      if(taskWasStopped(runtime,event.message_id)||(active?.message_id===event.message_id&&readStop(runtime,active.run_id)))throw Error('task_stopped_before_reply');
      verifyContextEpoch(runtime,event,config,spec.epoch);
      const result=updateProgress(runtime,event,config,{stage:"verifying",part:spec.part,text:spec.content},im);
      if(result.terminal) {
        if(!receipt?.reply_id)throw Error('progress_already_terminal');
        return {ok:true,reply_id:receipt.reply_id,verification:"reply_verified"};
      }
      receipt={message_id:event.message_id,payload_hash:digest(JSON.stringify(spec)),reply_id:result.reply_id,state:"reply_verified",reply:result.reply,epoch:spec.epoch,progress_card:true};
      writeFileSync(path,JSON.stringify(receipt));
      try{recordVerifiedReply(runtime,config,event,{...result.reply,msg_type:"text",content:Object.values(readProgress(runtime,event.message_id).parts).join('\n\n')},spec.epoch);}catch{}
      return {ok:true,reply_id:result.reply_id,verification:"reply_verified"};
    }

    if(receipt?.payload_hash!==undefined&&receipt.payload_hash!==digest(JSON.stringify(spec))) throw new Error("reply_part_payload_changed");
    if(!receipt?.reply_id) {
      const active=readActive(runtime);
      if(taskWasStopped(runtime,event.message_id)||(active?.message_id===event.message_id&&
        (['stopping','user_cancelled','task_timeout','worker_failed','supervisor_error'].includes(active.state)||readStop(runtime,active.run_id))))
        throw new Error('task_stopped_before_reply');
      verifyContextEpoch(runtime,event,config,spec.epoch);
      if(receipt?.state==="sending") throw new Error("reply_send_uncertain_reconcile_required");
      receipt={message_id:event.message_id,payload_hash:digest(JSON.stringify(spec)),state:"sending",epoch:spec.epoch};
      writeFileSync(path,JSON.stringify(receipt));
      const args=spec.type==="text"?["--text",spec.content]:["--msg-type",spec.type,"--content",JSON.stringify(spec.content)];
      const sent=im("+messages-reply",["--message-id",event.message_id,...args,"--idempotency-key","bc-"+key.slice(0,40)]);
      if(!sent.message_id||sent.chat_id!==event.chat_id) throw new Error("reply_receipt_mismatch");
      receipt={...receipt,reply_id:sent.message_id,state:"sent"};
      writeFileSync(path,JSON.stringify(receipt));
      try {projectRecord(runtime,config,event,{id:sent.message_id,message_id:event.message_id,reply_id:sent.message_id,
        role:"assistant",content_type:spec.type,body:JSON.stringify(spec.content),verification:"sent",
        source_time:new Date().toISOString(),epoch:spec.epoch});} catch { /* original receipt survives */ }
    }
    const read=im("+messages-mget",["--message-ids",receipt.reply_id,"--no-reactions"]);
    const reply=read.messages?.find(m=>m.message_id===receipt.reply_id);
    if(!reply||reply.msg_type!==spec.type||reply.deleted||reply.chat_id!==event.chat_id||reply.reply_to!==event.message_id||
      reply.sender?.open_bot_id!==config.bot_open_id) throw new Error("reply_readback_identity_mismatch");
    const body=typeof reply.content==="string"?reply.content:JSON.stringify(reply.content);
    if(spec.type==="text"?body!==spec.content:
      (spec.expected_text??[]).some(text=>!body.includes(text))||(spec.expected_key&&!body.includes(spec.expected_key)))
      throw new Error("reply_readback_content_mismatch");
    receipt={...receipt,state:"reply_verified",reply};writeFileSync(path,JSON.stringify(receipt));
    try {recordVerifiedReply(runtime,config,event,reply,spec.epoch);} catch { /* replay from receipt, not resend */ }
    return {ok:true,reply_id:receipt.reply_id,verification:"reply_verified"};
  });
}

if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url) {
  const root=join(dirname(fileURLToPath(import.meta.url)),".."),runtime=join(root,"runtime");
  try {
    const [id,file]=process.argv.slice(2),path=resolve(root,file??""),rel=relative(root,path);
    if(!file||isAbsolute(file)||rel.startsWith("..")||isAbsolute(rel)) throw new Error("invalid_reply_path");
    const config=JSON.parse(readFileSync(join(root,"config/bridge.json"),"utf8"));
    const event=readFileSync(join(runtime,"inbox.ndjson"),"utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse).find(e=>e.message_id===id);
    const cli=process.env.LARK_CLI_EXE??join(process.env.APPDATA,"npm/node_modules/@larksuite/cli/bin/lark-cli.exe");
    const im=(cmd,args)=>{
      const argv=cmd==="patch-card"?["api","PATCH",`/open-apis/im/v1/messages/${args[0]}`,"--data",JSON.stringify({content:JSON.stringify(args[1])})]:["im",cmd,...args];
      const result=JSON.parse(execFileSync(cli,[...argv,"--profile",config.profile,"--as","bot","--format","json"],
        {cwd:root,windowsHide:true,timeout:30000,encoding:"utf8",env:{...process.env,LARKSUITE_CLI_NO_UPDATE_NOTIFIER:"1",LARKSUITE_CLI_NO_SKILLS_NOTIFIER:"1"}}));
      if(result.ok!==true) throw new Error("im_failed");return result.data;
    };
    console.log(JSON.stringify(scopedReply(runtime,event,config,JSON.parse(readFileSync(path,"utf8")),im)));
  } catch(error) {console.error(JSON.stringify({ok:false,error:error.message}));process.exitCode=1;}
}
