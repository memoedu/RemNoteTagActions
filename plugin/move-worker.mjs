import {request} from './api.mjs';

const valid=x=>typeof x==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(x);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const fail=code=>{throw Error(code);};
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const hash=async value=>{
  const bytes=new TextEncoder().encode(JSON.stringify(value));
  const raw=await crypto.subtle.digest('SHA-256',bytes);
  return Array.from(new Uint8Array(raw),b=>b.toString(16).padStart(2,'0')).join('');
};
const currentKb=async plugin=>(await plugin.kb.getCurrentKnowledgeBaseData())?._id;
const openIds=async plugin=>[...new Set((await plugin.window.getOpenPaneRemIds()).filter(valid))];

async function checkWindow(plugin,job,stopped){
  if(stopped()||Date.now()>=job.expiresAt)fail('expired');
  if(await currentKb(plugin)!==job.kbId)fail('kb_changed');
  if(!(await openIds(plugin)).some(id=>job.panes.includes(id)))fail('window_changed');
  if(stopped()||Date.now()>=job.expiresAt)fail('expired');
}

async function load(plugin,ids) {
  const found=new Map();
  for(let i=0;i<ids.length;i+=48){
    const chunk=ids.slice(i,i+48);
    const rems=await plugin.rem.findMany(chunk);
    for(const rem of rems??[]){
      if(!rem||!chunk.includes(rem._id)||found.has(rem._id))fail('missing');
      found.set(rem._id,rem);
    }
  }
  if(found.size!==ids.length)fail('missing');
  return found;
}

function children(rem){
  const ids=rem.children??[];
  if(!Array.isArray(ids)||!ids.every(valid)||new Set(ids).size!==ids.length)fail('invalid_tree');
  return ids;
}

async function regular(rem){
  // RemType.PORTAL = 6. Moving an item displayed through a portal, a database
  // property or a powerup is ambiguous. Only handle physical outline nodes.
  if(rem.type===6||await rem.isPowerup?.()===true||await rem.isProperty?.()===true||
     await rem.isTable?.()===true)fail('special_rem');
}

async function cardState(rem) {
  const cards=await rem.getCards();
  if(!Array.isArray(cards))fail('cards_unavailable');
  return cards.map(c=>{
    if(!valid(c?._id)||c.remId!==rem._id)fail('cards_unavailable');
    // A new card may not yet have a history. A practiced card without
    // accessible history cannot be verified, so leave the whole batch alone.
    const fresh=c.repetitionHistory==null&&Number.isFinite(c.createdAt)&&Number.isFinite(c.nextRepetitionTime)&&
      Math.abs(c.createdAt-c.nextRepetitionTime)<=2000&&c.lastRepetitionTime==null&&!c.timesWrongInRow;
    if(!fresh&&(!Array.isArray(c.repetitionHistory)||c.repetitionHistory.some(r=>
      !Number.isFinite(r?.date)||!Number.isFinite(r.score))))fail('cards_unavailable');
    // Compare recall data locally. Never send individual grades or text.
    return [c._id,c.remId,c.type,c.createdAt,c.nextRepetitionTime,c.timesWrongInRow,
      c.lastRepetitionTime,c.repetitionHistory?.map(r=>[r.date,r.score,r.isCram,r.scheduled,r.responseTime])];
  }).sort((a,b)=>a[0].localeCompare(b[0]));
}

async function observe(plugin,job,stopped,watch=[]){
  const {ids,target,nodes}=job.plan;
  const roots=new Set(ids),expected=new Map(),parents=[],tree=[],states=[];
  for(const [key,parent] of nodes){
    if(!valid(key)||expected.has(key)||key===target||roots.has(key)!==(parent===null)||
       (parent!==null&&!expected.has(parent)))fail('invalid_tree');
    expected.set(key,[]);
    if(parent!==null)expected.get(parent).push(key);
  }
  await checkWindow(plugin,job,stopped);
  const records=await load(plugin,[...expected.keys(),target]);
  const dest=records.get(target);
  await regular(dest);
  for(const id of ids){
    const rem=records.get(id);
    if(!rem)fail('missing');
    await regular(rem);
    const parent=rem.parent??null;
    if(parent!==null&&!valid(parent))fail('invalid_tree');
    if(roots.has(parent))fail('overlap');
    parents.push(parent);
  }
  // Check the real ancestor chain instead of trusting displayed links or aliases.
  const ancestry=[],visited=new Set();
  let cursor=dest;
  for(;;){
    if(expected.has(cursor._id))fail('cycle');
    if(visited.has(cursor._id)||visited.size>=128)fail('invalid_tree');
    visited.add(cursor._id);ancestry.push(cursor._id);
    if(cursor.parent==null)break;
    if(!valid(cursor.parent))fail('invalid_tree');
    cursor=(await load(plugin,[cursor.parent])).get(cursor.parent);
  }
  const watchIds=[...new Set([target,...parents.filter(Boolean),...watch])];
  const containers=await load(plugin,watchIds);
  const lists=watchIds.map(key=>[key,children(containers.get(key))]);
  const siblings=new Map(lists);
  if(!watch.length&&await hash(siblings.get(target))!==job.plan.targetChildren)fail('changed');
  for(const [i,key] of ids.entries()){
    if(parents[i]&&!siblings.get(parents[i])?.includes(key))fail('changed');
    if(roots.has(parents[i]))fail('overlap');
  }
  for(let start=0;start<nodes.length;start+=16){
    if(stopped()||Date.now()>=job.expiresAt)fail('expired');
    const chunk=nodes.slice(start,start+16);
    const facts=await Promise.all(chunk.map(async ([key,parent])=>{
      const rem=records.get(key);
      if(!roots.has(key)&&rem.parent!==parent)fail('changed');
      if(!same(children(rem),expected.get(key)))fail('changed');
      if(rem.type===6)fail('special_rem');
      return {key,parent,type:rem.type,cards:await cardState(rem)};
    }));
    for(const {key,parent,type,cards} of facts){
      tree.push([key,parent,type,expected.get(key)]);
      states.push(...cards);
    }
  }
  if(new Set(states.map(x=>x[0])).size!==states.length)fail('cards_unavailable');
  const payload=await hash([tree,states]);
  const guard=await hash([parents,lists,ancestry,payload,job.plan.content]);
  await checkWindow(plugin,job,stopped);
  return {guard,payload,parents,lists,ancestry,cardCount:states.length,remCount:nodes.length};
}

// Reading a large set of cards can take a while. Re-check the source and
// destination boundaries after the last network round trip, before moving.
async function checkBoundaries(plugin,job,before,stopped){
  const {ids}=job.plan;
  const {parents,lists,ancestry}=before;
  const keys=[...new Set([...ids,...lists.map(([key])=>key),...ancestry])];
  const latest=await load(plugin,keys);
  for(const [index,key] of ids.entries())
    if((latest.get(key).parent??null)!==parents[index])fail('changed');
  for(const [key,list] of lists)
    if(!same(children(latest.get(key)),list))fail('changed');
  for(const [index,key] of ancestry.entries())
    if((latest.get(key).parent??null)!==(ancestry[index+1]??null))fail('changed');
  await checkWindow(plugin,job,stopped);
}

function intendedLists(before,plan){
  const moved=new Set(plan.ids);
  return before.lists.map(([key,all])=>{
    const rest=all.filter(k=>!moved.has(k));
    if(key!==plan.target)return [key,rest];
    return [key,plan.position==='top'?[...plan.ids,...rest]:[...rest,...plan.ids]];
  });
}

const safeErrors=new Set(['expired','kb_changed','window_changed','missing','cards_unavailable',
  'cycle','overlap','invalid_tree','special_rem','changed','not_permitted','no_change']);

// Exactly one native bulk operation. A lost response is never a reason to
// issue a second move, delete or reconstruct any Rem.
export async function handleMove(plugin,job,permit,stopped=()=>false){
  let issued=false;
  try{
    const before=await observe(plugin,job,stopped);
    const {ids,target,position}=job.plan;
    const desired=intendedLists(before,job.plan);
    const unchanged=same(before.lists,desired);
    const facts={parents:before.parents,guard:before.guard,remCount:before.remCount,cardCount:before.cardCount};
    if(job.op==='preview')return {...facts,unchanged};
    if(job.op!=='commit'||before.guard!==job.guard)fail('changed');
    if(unchanged)return {...facts,unchanged:true,verified:true};
    if(typeof plugin.rem.moveRems!=='function')fail('not_permitted');
    if(!(await permit(before.guard)))fail('not_permitted');
    await checkBoundaries(plugin,job,before,stopped);
    const index=position==='top'?0:before.lists[0][1].length;
    issued=true;
    let rejected=false;
    try{await plugin.rem.moveRems(ids,target,index);}catch{rejected=true;}
    const after=await observe(plugin,job,stopped,before.lists.map(([key])=>key));
    if(after.payload!==before.payload||!same(after.ancestry,before.ancestry))return {error:'unverified'};
    if(same(after.lists,before.lists)&&same(after.parents,before.parents)){
      return {error:rejected?'not_permitted':'no_change'};
    }
    if(!same(after.lists,desired)||after.parents.some(id=>id!==target))return {error:'unverified'};
    return {...facts,verified:true,unchanged:false};
  }catch(error){
    return {error:issued?'unverified':safeErrors.has(error?.message)?error.message:'sdk_unavailable'};
  }
}

export function startMoveWorker(plugin,role='index'){
  let stopped=false;
  async function run(){
    while(!stopped){
      try{
        const kbId=await currentKb(plugin),panes=await openIds(plugin);
        if(!valid(kbId)||!panes.length){await wait(2500);continue;}
        const {job,idleMs}=await request('/api/move/poll',{kbId,panes,role});
        if(idleMs){await wait(idleMs);continue;}
        if(!job||stopped)continue;
        const identity={kbId,jobId:job.jobId};
        const result=job.kbId!==kbId?{error:'kb_changed'}:
          await handleMove(plugin,job,async guard=>
            (await request('/api/move/permit',{...identity,guard})).ok===true,()=>stopped);
        await request('/api/move/result',{...identity,result});
      }catch{await wait(3000);}
    }
  }
  void run();
  return ()=>{stopped=true;};
}
