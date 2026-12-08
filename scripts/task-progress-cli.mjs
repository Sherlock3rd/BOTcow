import {readFileSync} from 'node:fs';
import {dirname,join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {updateProgress,progressIm,readProgress} from './task-progress.mjs';
import {readActive} from './task-control.mjs';
const root=join(dirname(fileURLToPath(import.meta.url)),'..'),runtime=join(root,'runtime');
try{
  const [id,stage]=process.argv.slice(2),config=JSON.parse(readFileSync(join(root,'config/bridge.json'),'utf8'));
  const event=readFileSync(join(runtime,'inbox.ndjson'),'utf8').split(/\r?\n/).filter(Boolean).map(JSON.parse).find(e=>e.message_id===id);
  if(stage==='running'){
    const a=readActive(runtime);if(a?.message_id!==id||a.state!=='running')process.exit(0);
    if(readProgress(runtime,id)?.stage==='verifying')process.exit(0);
  }
  console.log(JSON.stringify(updateProgress(runtime,event,config,{stage},progressIm(root,config))));
}catch(error){console.error(JSON.stringify({ok:false,error:error.message}));process.exitCode=1;}
