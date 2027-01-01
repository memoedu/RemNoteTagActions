import {join} from 'node:path';
import {id,jsonRead,same} from './io.mjs';
import {bad,buildPlan,matchesReadback,validIds,validateTarget} from './move-plan.mjs';

const desktop='http://127.0.0.1:7788/mcp';
async function post(url,headers,data,signal,timeout=20000){
  const res=await fetch(url,{
    method:'POST',headers:{...headers,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},
    body:JSON.stringify(data),redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(timeout)])
  });
  const text=await res.text();
  if(!res.ok){
    if(res.status===404)bad('disabled');
    if(res.status===401||res.status===403)bad('connection');
    let reason;
    try{reason=JSON.parse(text).error;}catch{}
    if(['expired','busy','not_permitted','changed','invalid_request'].includes(reason))bad(reason);
    bad('connection');
  }
  if(text.trimStart().startsWith('{'))return JSON.parse(text);
  for(const line of text.split(/\r?\n/)){
    if(line.startsWith('data:')){
      const message=JSON.parse(line.slice(5));
      if(message.id===1)return message;
    }
  }
  bad('connection');
}

// Desktop MCP supplies content and window identity. The SDK sees only the exact
// IDs, hierarchy and digests needed for its one native reparenting operation.
export async function desktopMoves({sourcePath,dataRoot,port=43171},signal,send=post){
  const source=(await jsonRead(sourcePath)).mcpServers?.remnote;
  if(source?.url!==desktop||!source.http_headers||!Number.isInteger(port)||port<1||port>65535)bad('connection');
  const local=await jsonRead(join(dataRoot,'transport.json'));
  const client=await jsonRead(join(dataRoot,'move-transport.json'),null);
  if(!client?.token)bad('disabled');
  if(!local.token)bad('connection');
  async function read(name,args={}){
    const rpc=await send(desktop,source.http_headers,{jsonrpc:'2.0',id:1,
      method:'tools/call',params:{name,arguments:args}},signal);
    const result=rpc.result;
    if(!result||result.isError)bad('missing');
    const value=result.structuredContent??JSON.parse(result.content.find(c=>c.type==='text').text);
    if(value.ok===false)bad('missing');
    return value;
  }
  return {
    async panes(){
      const open=await read('read_open_documents');
      const panes=[...new Set((open.open_documents??[]).map(doc=>doc.document_id).filter(id))];
      if(!validIds(panes,100))bad('window_changed');
      return panes;
    },
    async docs(ids){
      const docs=[];
      for(let i=0;i<ids.length;i+=8){
        const chunk=ids.slice(i,i+8);
        const r=await read('read_docs_raw',{ids:chunk});
        for(const key of chunk){
          const found=r.documents?.filter(doc=>doc.document_id===key);
          if(found?.length!==1)bad('missing');
          docs.push(found[0]);
        }
      }
      return docs;
    },
    async command(route,body={}){
      const r=await send('http://127.0.0.1:'+port+'/api/move/'+route,
        {Authorization:'Bearer '+local.token,'X-RNTA-Move':client.token},body,signal,121000);
      if(r.error)bad(r.error);
      return r;
    }
  };
}

const checkPanes=async (api,before)=>{
  const current=await api.panes();
  const common=current.filter(x=>before.includes(x));
  if(!common.length)bad('window_changed');
  return common;
};

export async function runMove(api,op,options){
  if(op==='status')return api.command('status');
  if(!['preview','commit'].includes(op))bad('invalid_request');
  const {previewId}=options;
  const selected=op==='preview'?options:await api.command('resolve',{previewId});
  validateTarget(selected);
  const {ids,target}=selected;
  const expectedKb=op==='preview'?options.expectedKb:selected.kbId;
  if(options.expectedKb!==undefined&&options.expectedKb!==expectedKb)bad('kb_changed');
  const panes=await api.panes();
  const before=buildPlan(await api.docs([...ids,target]),selected);
  const active=await checkPanes(api,panes);
  let result;
  try{
    result=await api.command('start',{op,plan:before.plan,previewId,panes:active,expectedKb});
  }catch(e){
    // With a lost response we cannot know whether the client got the permit.
    if(op==='commit'&&!['no_reader','expired','busy','cancelled','kb_changed','window_changed','missing',
      'cycle','changed','invalid_tree','special_rem','cards_unavailable','not_permitted','sdk_unavailable',
      'no_change','invalid_request','disabled','unlisted_node','too_large'].includes(e.message))bad('unverified');
    throw e;
  }
  if(!id(result.kbId)||(expectedKb&&result.kbId!==expectedKb))
    bad(op==='commit'?'unverified':'kb_changed');
  const output={kbId:result.kbId,remCount:result.remCount,cardCount:result.cardCount,
    auxiliaryLeafCount:result.auxiliaryLeafCount??0,
    position:selected.position,destination:before.destination,
    sources:before.roots.map(({id,title,remCount},index)=>({id,title,remCount,oldParent:result.parents[index]}))};
  if(op==='preview'){
    await checkPanes(api,active);
    return {...output,status:'preview',preview_id:result.previewId,expiresAt:result.expiresAt,
      wouldChange:!result.unchanged};
  }
  try{
    if(!result.verified)bad('unverified');
    await checkPanes(api,active);
    const after=buildPlan(await api.docs([...ids,target]),selected);
    if(!matchesReadback(before,after)||!same(after.destination,before.destination))bad('unverified');
    await checkPanes(api,active);
    return {...output,status:result.unchanged?'already_in_place':'moved',
      verified:{subtrees:true,parentsAndOrder:true,cardsAndRepetitions:true}};
  }catch{bad('unverified');}
}
