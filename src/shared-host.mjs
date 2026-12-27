import {join} from 'node:path';
import {loadConfig} from './config.mjs';
import {Runtime} from './runtime.mjs';
import {jsonRead} from './io.mjs';
import {createHandler} from './server.mjs';
import {acquireLease} from './lease.mjs';

// The existing shared gateway checks triggers without creating or resending a
// Thread. The original worker remains the sole owner of active native turns.
export async function sharedPluginBinding(configFile) {
  const config=await loadConfig(configFile);
  const {token}=await jsonRead(join(config.dataRoot,'transport.json'));
  const port=config.port??43171;
  const settings={pluginId:'remnote-tag-actions',paths:{dataRoot:config.dataRoot},localTransport:{discoveryFile:join(config.dataRoot,'service.json')}};
  const isHeartbeat=req=>req.method==='POST'&&req.url==='/api/plugin';
  return {settings,token,pollMs:config.pollMs,isHeartbeat,
    async probe() {
      const runtime=new Runtime(config);
      try{return await runtime.probe();}finally{await runtime.close();}
    },
    async handleHeartbeat(req,res) {
      // Legacy installed frames report every 20 seconds. Record the registration
      // with the same KB checks and writer lease without waking a dormant worker.
      const release=await acquireLease(config.dataRoot),runtime=new Runtime(config);
      try{await createHandler(runtime,{token,getPort:()=>port})(req,res);}
      finally{try{await runtime.close();}finally{await release();}}
    }};
}
