import {join} from 'node:path';
import {loadConfig} from './config.mjs';
import {Runtime} from './runtime.mjs';
import {jsonRead} from './io.mjs';
import {createHandler,pluginFiles} from './server.mjs';
import {acquireLease} from './lease.mjs';

// The existing shared gateway checks triggers without creating or resending a
// Thread. The original worker remains the sole owner of active native turns.
export async function sharedPluginBinding(configFile) {
  const config=await loadConfig(configFile);
  const {token}=await jsonRead(join(config.dataRoot,'transport.json'));
  const port=config.port??43171;
  const settings={pluginId:'remnote-tag-actions',paths:{dataRoot:config.dataRoot},localTransport:{discoveryFile:join(config.dataRoot,'service.json')}};
  const isHeartbeat=req=>req.method==='POST'&&req.url==='/api/plugin';
  const isPassive=req=>{
    const path=new URL(req.url,'http://localhost').pathname;
    if(isHeartbeat(req)||req.method==='OPTIONS'&&path.startsWith('/api/'))return true;
    return req.method==='GET'&&(['/health','/api/status','/api/actions'].includes(path)||Object.hasOwn(pluginFiles,path)||/^\/api\/chats\/[\w-]+$/.test(path));
  };
  let capabilities,verifying,nextCapabilityCheck=0,probeError=null,capabilityError=null;
  async function handlePassive(req,res){
    const runtime=new Runtime(config);
    // Registration alone writes metadata; history/status and static files are read-only.
    const release=isHeartbeat(req)?await acquireLease(config.dataRoot):null;
    const getCapabilities=async()=>{
      if(Date.now()>=nextCapabilityCheck){
        verifying??=runtime.ready().then(value=>{capabilities=value;capabilityError=null;nextCapabilityCheck=Date.now()+60000;})
          .catch(error=>{capabilityError=error.message;nextCapabilityCheck=Date.now()+5000;}).finally(()=>{verifying=undefined;});
        await verifying;
      }
      return capabilities;
    };
    try{await createHandler(runtime,{token,getPort:()=>port,getCapabilities,health:()=>({busy:false,bridgeError:probeError??capabilityError})})(req,res);}
    finally{try{await runtime.close();}finally{await release?.();}}
  }
  return {settings,token,pollMs:config.pollMs,isHeartbeat,isPassive,handlePassive,handleHeartbeat:handlePassive,
    async probe() {
      const runtime=new Runtime(config);
      try{const triggered=await runtime.probe();probeError=null;return triggered;}
      catch(error){probeError=error.message;throw error;}finally{await runtime.close();}
    }};
}
