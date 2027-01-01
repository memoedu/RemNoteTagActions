import assert from 'node:assert/strict';
import test from 'node:test';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {mkdtemp,mkdir,writeFile} from 'node:fs/promises';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {Runtime} from '../src/runtime.mjs';
import {serve} from '../src/server.mjs';
import {jsonRead,jsonWrite} from '../src/io.mjs';
import {moveServer} from '../src/move-mcp.mjs';
import {desktopMoves,runMove} from '../src/move-desktop.mjs';
import {buildPlan,validatePlan} from '../src/move-plan.mjs';
import {handleMove} from '../plugin/move-worker.mjs';
import {MoveBridge,moveRequest} from '../src/move-bridge.mjs';

const spec={ids:['a','b'],target:'dest',position:'bottom'};
const secret='a'.repeat(64);
const defaultJob={kbId:'one',panes:['visible'],op:'preview',expiresAt:Date.now()+180000};

function fixture(){
  const history=[{date:123456789,score:0,isCram:true},{date:123457000,score:1}];
  const cards=[
    {_id:'forward',remId:'leaf',type:'forward',repetitionHistory:history,nextRepetitionTime:124000000},
    {_id:'reverse',remId:'leaf',type:'backward',repetitionHistory:[]},
    {_id:'blank',remId:'b',type:{clozeId:'cloze'},repetitionHistory:[]}
  ];
  const nodes=new Map();
  function add(_id,parent,children=[]){
    nodes.set(_id,{_id,parent,children,type:0,getCards:async()=>cards.filter(c=>c.remId===_id)});
  }
  add('old',null,['a','keep','b']);add('a','old',['leaf']);add('b','old');add('keep','old');
  add('leaf','a');add('dest',null,['first']);add('first','dest');add('visible',null);
  const events=[];
  let kb='one',panes=['visible'];
  const plugin={
    kb:{getCurrentKnowledgeBaseData:async()=>({_id:kb})},
    window:{getOpenPaneRemIds:async()=>panes},
    rem:{
      findMany:async ids=>ids.filter(key=>nodes.has(key)).reverse().map(key=>({...nodes.get(key),children:[...nodes.get(key).children]})),
      moveRems:async(ids,target,index)=>{
        events.push({ids,target,index});
        for(const source of ids){
          const rem=nodes.get(source);
          if(rem.parent){
            const parent=nodes.get(rem.parent);
            parent.children=parent.children.filter(id=>id!==source);
          }
          rem.parent=target;
        }
        nodes.get(target).children.splice(index,0,...ids);
      }
    }
  };
  const docs=ids=>ids.map(key=>{
    const rows=[];
    function visit(id,level){
      const rem=nodes.get(id);
      rows.push('   '.repeat(level)+(level?'- ':'')+(rem.name??id)+' — Rem:<rem>'+id+'</rem>');
      for(const child of rem.children)visit(child,level+1);
    }
    visit(key,0);
    return {document_id:key,title:nodes.get(key).name??key,raw_document_text:rows.join('\n')+
      '\n\n## Rem Reference Backlinks\n- Unrelated — Rem:<rem>elsewhere</rem>'};
  });
  const plan=(selection=spec)=>buildPlan(docs([...selection.ids,selection.target]),selection).plan;
  const job=(selection=spec)=>({...defaultJob,plan:plan(selection)});
  return {nodes,cards,plugin,docs,plan,job,events,switchKb:()=>{kb='two';},switchPane:()=>{panes=['other'];}};
}

async function prepared(f,selection=spec){
  const job=f.job(selection),preview=await handleMove(f.plugin,job);
  assert(!preview.error,preview.error);assert.equal(f.events.length,0);
  return {...job,op:'commit',guard:preview.guard};
}

test('SDK uses one in-place move, retaining all descendants, card IDs, schedules and sibling order',async()=>{
  for(const position of ['top','bottom']){
    const f=fixture(),snapshot=structuredClone(f.cards);
    const job=await prepared(f,{...spec,position});
    const result=await handleMove(f.plugin,job,async()=>true);
    assert(result.verified,result.error);assert.equal(result.cardCount,3);assert.equal(result.remCount,3);
    assert.deepEqual(f.events,[{ids:spec.ids,target:'dest',index:position==='top'?0:1}]);
    assert.deepEqual(f.nodes.get('old').children,['keep']);
    assert.deepEqual(f.nodes.get('dest').children,position==='top'?['a','b','first']:['first','a','b']);
    assert.equal(f.nodes.get('leaf').parent,'a');assert.deepEqual(f.cards,snapshot);
    const again=await handleMove(f.plugin,job,async()=>true);
    assert.equal(again.error,'changed');assert.equal(f.events.length,1);
  }
});
test('non-rendered destination children keep their physical order and stay in the preview guard',async()=>{
  const f=fixture(),job=f.job();
  f.nodes.get('dest').children=['hidden1','first','hidden2'];
  const preview=await handleMove(f.plugin,job);
  assert(!preview.error,preview.error);
  const commit={...job,op:'commit',guard:preview.guard};
  f.nodes.get('dest').children=['first','hidden1','hidden2'];
  assert.equal((await handleMove(f.plugin,commit,()=>assert.fail('stale preview'))).error,'changed');
  f.nodes.get('dest').children=['hidden1','first','hidden2'];
  assert((await handleMove(f.plugin,commit,async()=>true)).verified);
  assert.deepEqual(f.nodes.get('dest').children,['hidden1','first','hidden2','a','b']);
  assert.equal(f.events[0].index,3);
  const g=fixture(),p=g.job();
  g.nodes.get('dest').children=['hidden'];
  assert.equal((await handleMove(g.plugin,p)).error,'invalid_tree');
  g.nodes.get('dest').children=['first','a'];
  assert.equal((await handleMove(g.plugin,p)).error,'invalid_tree');
  g.nodes.get('dest').children=['first'];
  g.nodes.get('a').children.push('hidden');
  assert.equal((await handleMove(g.plugin,p)).error,'missing');
  assert.throws(()=>validatePlan({...p.plan,visibleChildren:[]}),/invalid_request/);
});
test('only fully verified auxiliary leaves can accompany the displayed subtree',async()=>{
  const f=fixture(),job=f.job(),a=f.nodes.get('a');
  const hidden={_id:'aux',parent:'a',type:0,updatedAt:7,children:[],
    isDocument:async()=>false,isPowerup:async()=>false,getCards:async()=>[]};
  f.nodes.set('aux',hidden);
  a.children.unshift('aux');
  const preview=await handleMove(f.plugin,job);
  assert.equal(preview.auxiliaryLeafCount,1);
  const write={...job,op:'commit',guard:preview.guard};
  for(const patch of [
    {parent:'unrelated'},{children:['leaf']},{type:6},{updatedAt:undefined},{isDocument:async()=>true},
    {isPowerup:async()=>true},{getCards:async()=>[{_id:'omitted',remId:'aux',repetitionHistory:[]}]}
  ]){
    f.nodes.set('aux',{...hidden,...patch});
    assert.equal((await handleMove(f.plugin,write,()=>assert.fail('unexpected move'))).error,'unlisted_node');
  }
  f.nodes.set('aux',{...hidden,updatedAt:8});
  assert.equal((await handleMove(f.plugin,write,()=>assert.fail('stale version'))).error,'changed');
  f.nodes.set('aux',hidden);
  const result=await handleMove(f.plugin,write,async()=>true);
  assert(result.verified);assert.equal(result.auxiliaryLeafCount,1);assert.equal(result.cardCount,3);
  assert.deepEqual(a.children,['aux','leaf']);assert.equal(f.events.length,1);
});
test('same parent reorder and no-op have stable results, without a duplicate write',async()=>{
  const f=fixture(),args={ids:['b','a'],target:'old',position:'bottom'};
  const job=await prepared(f,args);
  assert((await handleMove(f.plugin,job,async()=>true)).verified);
  assert.deepEqual(f.nodes.get('old').children,['keep','b','a']);
  const preview=await handleMove(f.plugin,f.job(args));
  assert(preview.unchanged);
  const same=await handleMove(f.plugin,{...f.job(args),op:'commit',guard:preview.guard},()=>assert.fail('unneeded permit'));
  assert(same.verified&&same.unchanged);assert.equal(f.events.length,1);
});
test('can move a top-level document and a node from another branch together',async()=>{
  const f=fixture(),job=await prepared(f,{ids:['visible','leaf'],target:'dest',position:'top'});
  const r=await handleMove(f.plugin,job,async()=>true);
  assert(r.verified);assert.deepEqual(r.parents,[null,'a']);
  assert.deepEqual(f.nodes.get('dest').children,['visible','leaf','first']);
});
test('MCP rejects overlapping roots, malformed or incomplete trees, self and descendants',()=>{
  const f=fixture();
  assert.throws(()=>f.plan({...spec,ids:['a','leaf']}),/overlap/);
  assert.throws(()=>f.plan({...spec,target:'leaf'}),/cycle/);
  assert.throws(()=>f.plan({...spec,target:'a'}),/cycle/);
  for(const ids of [['a','a'],['../unsafe'],[],Array.from({length:51},(_,i)=>String(i))]){
    assert.throws(()=>buildPlan([],{...spec,ids}),/invalid_request/);
  }
  const docs=f.docs(['a','b','dest']);
  assert.throws(()=>buildPlan([{...docs[0],truncated:true},...docs.slice(1)],spec),/incomplete/);
  assert.throws(()=>buildPlan([{...docs[0],raw_document_text:'cut off'},...docs.slice(1)],spec),/incomplete/);
  const plan=f.plan();validatePlan(plan);
  assert.throws(()=>validatePlan({...plan,nodes:[['a',null],['b','unrelated']]}));
  assert.equal(plan.nodes.length,3);
  assert(!JSON.stringify(plan).includes('Unrelated'));
});
test('SDK refuses changed parents, special nodes, missing cards, changed reviews, stale windows and cancellation',async()=>{
  for(const [name,change] of [
    ['review',f=>f.cards[0].repetitionHistory.push({date:999,score:1})],
    ['unknown history',f=>delete f.cards[0].repetitionHistory],
    ['parent',f=>f.nodes.get('a').parent='dest'],['children',f=>f.nodes.get('a').children=[]],
    ['new sibling',f=>f.nodes.get('dest').children.push('added')],
    ['loop',f=>f.nodes.get('dest').parent='leaf'],['portal',f=>f.nodes.get('dest').type=6],
    ['table',f=>f.nodes.get('dest').isTable=async()=>true],
    ['missing',f=>f.nodes.delete('b')],['kb',f=>f.switchKb()],['pane',f=>f.switchPane()],
    ['mismatch',f=>f.cards[0]._id='invalid id']
  ]){
    const f=fixture(),job=await prepared(f);
    change(f);
    const r=await handleMove(f.plugin,job,()=>assert.fail('unexpected permit'));
    assert(r.error,name);assert.equal(f.events.length,0,name);
  }
  const f=fixture(),job=await prepared(f);
  assert.equal((await handleMove(f.plugin,job,async()=>{f.nodes.get('a').children.push('late');return true;})).error,'changed');
  f.nodes.get('a').children.pop();
  assert.equal((await handleMove(f.plugin,job,async()=>{f.nodes.get('dest').children.push('added');return true;})).error,'changed');
  f.nodes.get('dest').children.pop();
  assert.equal((await handleMove(f.plugin,job,async()=>false)).error,'not_permitted');
  assert.equal((await handleMove(f.plugin,job,async()=>true,()=>true)).error,'expired');
  assert.equal((await handleMove(f.plugin,job,async()=>{f.switchKb();return true;})).error,'kb_changed');
  assert.equal(f.events.length,0);
});
test('a missing history is accepted only when the schedule confirms a fresh card',async()=>{
  const f=fixture(),card=f.cards[0];
  card.repetitionHistory=undefined;
  assert.equal((await handleMove(f.plugin,f.job())).error,'cards_unavailable');
  card.createdAt=card.nextRepetitionTime-50;
  assert.equal((await handleMove(f.plugin,f.job())).cardCount,3);
  card.lastRepetitionTime=card.createdAt;
  assert.equal((await handleMove(f.plugin,f.job())).error,'cards_unavailable');
});
test('SDK never repeats a possibly completed operation and detects lost cards or history',async()=>{
  for(const reason of ['lost','history','deleted','not_permitted','no_change']){
    const f=fixture(),job=await prepared(f),move=f.plugin.rem.moveRems;
    let count=0;
    f.plugin.rem.moveRems=async(...args)=>{
      count++;
      if(reason==='not_permitted')throw Error('denied');
      if(reason==='no_change')return;
      await move(...args);
      if(reason==='deleted')f.cards.pop();
      if(reason==='history')f.cards[0].repetitionHistory=[];
      if(reason==='lost')throw Error('connection closed after SDK write');
    };
    const result=await handleMove(f.plugin,job,async()=>true);
    assert.equal(count,1);
    if(reason==='lost')assert(result.verified);
    else assert.equal(result.error,['not_permitted','no_change'].includes(reason)?reason:'unverified');
  }
});
test('single-use leases are KB-, window- and payload-bound, including concurrent requests',async()=>{
  const f=fixture(),b=new MoveBridge(secret,{waitMs:60,workMs:500});
  const start={op:'preview',plan:f.plan(),panes:['visible'],expectedKb:'one'};
  const pending=b.start(start);
  assert.throws(()=>b.start(start),/busy/);
  const poll=()=>b.poll({kbId:'one',panes:['visible']});
  const {job}=await poll();
  assert.throws(()=>b.permit(job));
  const result=await handleMove(f.plugin,job);
  assert.throws(()=>b.finish({...job,kbId:'two',result}));
  b.finish({...job,result});
  const {previewId}=await pending;
  const commit={...start,op:'commit',previewId};
  assert.throws(()=>b.start({...commit,expectedKb:'two'}),/changed/);
  assert.throws(()=>b.start({...commit,panes:['other']}),/changed/);
  assert.throws(()=>b.start({...commit,plan:{...commit.plan,position:'top'}}),/changed/);
  const submitted=b.start(commit);
  const {job:write}=await poll();
  assert.throws(()=>b.permit({...write,guard:'wrong'}));
  assert(b.permit(write).ok);assert.throws(()=>b.permit(write));
  b.finish({...write,result:{...result,verified:true}});
  assert((await submitted).verified);
  assert.throws(()=>b.start(commit),/expired/);
  assert.throws(()=>b.finish({...job,result}));
  b.close();
});
test('a new header can serve a cached index, while a connected index takes priority',async()=>{
  const b=new MoveBridge(secret),f=fixture();
  const view={kbId:'one',panes:['visible']};
  const input={op:'preview',plan:f.plan(),panes:view.panes};
  const header=b.poll({...view,role:'header'});
  assert((await b.poll({...view,role:'header'})).idleMs>0);
  const index=b.poll({...view,role:'index'});
  const first=b.start(input);
  const {job}=await index;
  b.finish({...job,result:await handleMove(f.plugin,job)});
  assert((await first).previewId);
  const second=b.start(input);
  const {job:next}=await header;
  b.finish({...next,result:await handleMove(f.plugin,next)});
  assert((await second).previewId);
  assert.equal(f.events.length,0);b.close();
});
test('disconnects, expiry, unknown readers and shutdown never dispatch a delayed write',async()=>{
  const b=new MoveBridge(secret,{waitMs:12,workMs:20,pollMs:50}),f=fixture();
  const input={op:'preview',plan:f.plan(),panes:['visible']};
  assert.equal((await b.start(input)).error,'no_reader');
  const control=new AbortController(),p=b.start(input,control.signal);
  const {job}=await b.poll({kbId:'one',panes:['visible']});
  control.abort();assert.equal((await p).error,'cancelled');
  assert.throws(()=>b.permit(job));
  await assert.rejects(moveRequest(b,{byKb:new Map()}, {},'poll',{kbId:'two'}),/kb_changed/);
  assert(!b.clientAllowed({headers:{origin:'null','x-rnta-move':secret}}));
  assert(!b.clientAllowed({headers:{'x-rnta-move':'wrong'}}));
  const reader=b.poll({kbId:'one',panes:['visible']});b.close();
  assert.equal((await reader).job,null);
});
test('MCP tool declarations and sidebar respect opt-in and omit raw errors',async()=>{
  const [a,b]=InMemoryTransport.createLinkedPair();
  const server=moveServer(async()=>{throw Error('private-token-not-for-client');});
  const client=new Client({name:'test',version:'1'});
  await server.connect(a);await client.connect(b);
  try{
    const tools=(await client.listTools()).tools;
    assert.deepEqual(tools.map(t=>[t.name,t.annotations.readOnlyHint]),[
      ['preview_move',true],['move_rems',false],['move_status',true]]);
    for(const [name,args] of [['preview_move',{source_ids:['a'],destination_id:'a'}],
       ['move_rems',{preview_id:'fake'}],['move_status',{}],['preview_move',{source_ids:['a'],destination_id:'dest',execute:true}]]){
      const r=await client.callTool({name,arguments:args});assert(r.isError);
      assert(!JSON.stringify(r).includes('private-token'));
    }
  }finally{await client.close();await server.close();}
  const config={dataRoot:tmpdir(),kbId:'one',moveNotes:true};
  const active=new Runtime(config);
  assert.match(await active.instructionPrompt('move'),/preview_move.*move_rems.*expected_kb_id 为 one/);
  assert.deepEqual(await active.attachmentPaths(),[]);
  assert.match(await active.instructionPrompt('move',[],null),/preview_move/);
  const selection={intent:'move',kbId:'one',remIds:['leaf'],capturedAt:Date.now()};
  assert.match(await active.instructionPrompt('move',[],selection),/当前选中的节点：leaf/);
  for(const bad of [{kbId:'other'},{remIds:[]},{capturedAt:0}]){
    await assert.rejects(active.instructionPrompt('move',[],{...selection,...bad}),/重新选择/);
  }
  assert.doesNotMatch(await new Runtime({...config,moveNotes:false}).instructionPrompt('test'),/preview_move/);
});

test('desktop MCP, authenticated HTTP bridge and SDK cooperate without copying content into jobs',async t=>{
  const root=await mkdtemp(join(tmpdir(),'rn-move-')),sourcePath=join(root,'mcp.json');
  await mkdir(join(root,'plugin'));
  await writeFile(join(root,'plugin','manifest.json'),JSON.stringify({requiredScopes:[{type:'All',level:'Read'}]}));
  const endpoint='http://127.0.0.1:7788/mcp';
  await jsonWrite(sourcePath,{mcpServers:{remnote:{url:endpoint,http_headers:{Authorization:'fixture'}}}});
  const config={kbId:'one',moveNotes:true,rules:[],dataRoot:root,artifactsRoot:root};
  const options={port:0,startPolling:false,ipv6:false};
  const service=await serve({config},options);t.after(()=>service.close());
  const port=service.server.address().port,base='http://127.0.0.1:'+port;
  const iframe={Authorization:'Bearer '+(await jsonRead(join(root,'transport.json'))).token};
  const clientHeader={'X-RNTA-Move':(await jsonRead(join(root,'move-transport.json'))).token};
  const request=(url,headers,data)=>fetch(url,{method:'POST',headers:{...headers,'Content-Type':'application/json'},
      body:JSON.stringify(data),signal:AbortSignal.timeout(6000)});
  const post=async(path,body,headers=iframe)=>{
    const r=await request(base+'/api/move/'+path,headers,body);
    return r.json();
  };
  const manifest=await (await fetch(base+'/manifest.json')).json();
  assert.deepEqual(manifest.requiredScopes,[{type:'All',level:'ReadCreateModify'}]);
  assert.equal((await (await fetch(base+'/api/actions',{headers:iframe})).json()).moveNotes,true);
  assert.equal((await request(base+'/api/move/status',clientHeader,{})).status,401);
  assert.equal((await post('status',{})).error,'not_permitted');
  assert.equal((await post('status',{},{...iframe,...clientHeader,Origin:'null'})).error,'not_permitted');
  assert.equal((await post('poll',{kbId:'two',panes:['visible']})).error,'kb_changed');
  const f=fixture(),configPath={port,sourcePath,dataRoot:root},signal=new AbortController().signal;
  f.nodes.get('leaf').name='private fixture';
  const api=await desktopMoves(configPath,signal,async(url,headers,body)=>{
    if(url===endpoint){
      assert.deepEqual(headers,{Authorization:'fixture'});
      const {name,arguments:args}=body.params;
      assert(['read_docs_raw','read_open_documents'].includes(name));
      const value=name==='read_docs_raw'?{documents:f.docs(args.ids)}:{open_documents:[{document_id:'visible'}]};
      return {result:{content:[{type:'text',text:JSON.stringify(value)}]}};
    }
    assert(url.startsWith(base+'/api/move/'));
    assert(!JSON.stringify(body).includes('private fixture'));
    const r=await request(url,headers,body);
    return r.json();
  });
  const statusApi=await desktopMoves(configPath,signal);
  assert.deepEqual(await runMove(statusApi,'status',{}),{enabled:true,reader:false,busy:false});
  const work=async(op,input,adjust=()=>{})=>{
    const task=runMove(api,op,input);
    const {job}=await post('poll',{kbId:'one',panes:['visible']});
    assert.equal(job.op,op);
    const id={kbId:'one',jobId:job.jobId};
    const result=await handleMove(f.plugin,job,async guard=>(await post('permit',{...id,guard})).ok);
    adjust();
    assert((await post('result',{...id,result})).ok);
    return task;
  };
  const preview=await work('preview',spec);
  assert.equal(preview.cardCount,3);assert.equal(preview.remCount,3);
  assert.equal(preview.sources[0].oldParent,'old');assert.equal(f.events.length,0);
  const args={previewId:preview.preview_id,expectedKb:preview.kbId};
  await assert.rejects(runMove(api,'commit',{...args,expectedKb:'two'}),/kb_changed/);
  f.nodes.get('dest').name='renamed';
  await assert.rejects(runMove(api,'commit',args),/changed/);
  delete f.nodes.get('dest').name;
  const moved=await work('commit',args);
  assert(moved.verified.cardsAndRepetitions);assert.equal(moved.status,'moved');
  await assert.rejects(runMove(api,'commit',args),/expired/);
  assert((await runMove(statusApi,'status',{})).reader);
  const again=await work('preview',spec);
  assert(!again.wouldChange);
  assert.equal((await work('commit',{...args,previewId:again.preview_id})).status,'already_in_place');
  assert.equal(f.events.length,1);
  const back=await work('preview',{...spec,target:'old'});
  await assert.rejects(work('commit',{...args,previewId:back.preview_id},
    ()=>{f.nodes.get('leaf').name='changed while reading back';}),/unverified/);
  assert.equal(f.events.length,2);
  const disabled=await serve({config:{...config,moveNotes:false}},options);t.after(()=>disabled.close());
  const off='http://127.0.0.1:'+disabled.server.address().port;
  assert.equal((await (await fetch(off+'/manifest.json')).json()).requiredScopes[0].level,'Read');
  assert.equal((await request(off+'/api/move/status',{...iframe,...clientHeader},{})).status,404);
  await jsonWrite(sourcePath,{mcpServers:{remnote:{url:'https://invalid.example/mcp',http_headers:{}}}});
  await assert.rejects(desktopMoves(configPath,signal),/connection/);
});
