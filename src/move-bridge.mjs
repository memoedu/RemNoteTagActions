import {randomBytes,randomUUID,timingSafeEqual} from 'node:crypto';
import {join} from 'node:path';
import {id,jsonRead,jsonWrite,same} from './io.mjs';
import {bad,MAX_NODES,validatePlan,validIds} from './move-plan.mjs';

const validHash=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
const failures=new Set(['expired','kb_changed','window_changed','missing','cards_unavailable','cycle',
  'overlap','invalid_tree','special_rem','changed','not_permitted','no_change','unverified','sdk_unavailable',
  'too_large','unlisted_node']);
const overlaps=(a,b)=>a.some(x=>b.includes(x));

// A separate client credential is never embedded in plugin frames. The normal
// iframe token can collect work and return results, but cannot initiate a move.
export async function makeMoves(config){
  const file=join(config.dataRoot,'move-transport.json');
  let secret=await jsonRead(file,null);
  if(!secret){
    secret={token:randomBytes(32).toString('hex')};
    await jsonWrite(file,secret);
  }
  if(!validHash(secret?.token))bad('invalid_move_secret');
  return new MoveBridge(secret.token);
}

export class MoveBridge {
  constructor(token,{pollMs=12000,waitMs=16000,workMs=100000,ttlMs=300000}={}){
    this.token=token;
    this.times={pollMs,waitMs,workMs,ttlMs};
    this.readers=new Set();
    this.previews=new Map();
    this.job=null;
    this.closed=false;
    this.lastSeen=0;
  }
  clientAllowed(req){
    const value=req.headers['x-rnta-move'];
    return req.headers.origin===undefined && validHash(value) &&
      timingSafeEqual(Buffer.from(value),Buffer.from(this.token));
  }
  prune(){
    for(const [key,entry] of this.previews)if(Date.now()>=entry.deadline)this.previews.delete(key);
  }
  get(previewId){
    this.prune();
    const p=this.previews.get(previewId);
    if(!p)bad('expired');
    return p;
  }
  poll({kbId,panes,role='index'},signal){
    if(this.closed||!id(kbId)||!validIds(panes,100)||!['header','index'].includes(role)||
       this.readers.size>=40)bad('invalid_reader');
    this.lastSeen=Date.now();
    // A newly opened pane can still serve the SDK while the desktop host has
    // an older index frame cached. Avoid a long poll per pane when not needed.
    if(role==='header'&&[...this.readers].some(r=>r.kbId===kbId&&overlaps(panes,r.panes)))
      return {job:null,idleMs:6000};
    return new Promise(resolve=>{
      const abort=()=>reader.finish(null);
      const reader={kbId,panes,role,finish:job=>{
        if(!this.readers.delete(reader))return;
        clearTimeout(timer);
        signal?.removeEventListener('abort',abort);
        resolve({job});
      }};
      const timer=setTimeout(abort,this.times.pollMs);
      this.readers.add(reader);
      if(signal?.aborted)return abort();
      signal?.addEventListener('abort',abort,{once:true});
      this.dispatch();
    });
  }
  dispatch(){
    const job=this.job;
    if(!job||job.claimed)return;
    const compatible=[...this.readers].filter(r=>
      (!job.expectedKb||r.kbId===job.expectedKb)&&overlaps(r.panes,job.panes));
    const reader=compatible.find(r=>r.role==='index')??compatible[0];
    if(!reader){
      if(!job.refreshed){
        job.refreshed=true;
        for(const r of this.readers)r.finish(null);
      }
      return;
    }
    job.claimed=reader.kbId;
    job.expiresAt=Math.min(Date.now()+this.times.workMs,job.preview?.deadline??Infinity);
    clearTimeout(job.timer);
    job.timer=setTimeout(()=>job.finish({error:job.permitted?'unverified':'expired'}),
      Math.max(0,job.expiresAt-Date.now()));
    reader.finish({jobId:job.id,kbId:job.claimed,panes:job.panes,plan:job.plan,
      op:job.op,expiresAt:job.expiresAt,guard:job.preview?.guard});
  }
  start({op,plan,panes,expectedKb,previewId},signal){
    if(this.closed||this.job)bad('busy');
    this.prune();
    if(!validIds(panes,100)||!['preview','commit'].includes(op)||
       (expectedKb!==undefined&&!id(expectedKb)))bad('invalid_request');
    validatePlan(plan);
    let preview;
    if(op==='commit'){
      preview=this.get(previewId);
      if(expectedKb!==preview.kbId||!same(plan,preview.plan)||!overlaps(preview.panes,panes))bad('changed');
      this.previews.delete(previewId);
      panes=panes.filter(p=>preview.panes.includes(p));
    }else if(this.previews.size>=32)bad('busy');
    return new Promise(resolve=>{
      const cancel=()=>{
        // Once permission has been sent, retain exclusive ownership until
        // verified readback or expiry, even if the original client leaves.
        if(!job.permitted)job.finish({error:'cancelled'});
      };
      const job={id:randomUUID(),op,plan,panes,expectedKb,preview,finish:value=>{
        if(this.job!==job)return;
        clearTimeout(job.timer);
        this.job=null;
        signal?.removeEventListener('abort',cancel);
        resolve(value);
      }};
      job.timer=setTimeout(()=>job.finish({error:'no_reader'}),this.times.waitMs);
      this.job=job;
      if(signal?.aborted)return cancel();
      signal?.addEventListener('abort',cancel,{once:true});
      this.dispatch();
    });
  }
  active({jobId,kbId}){
    const job=this.job;
    if(!job?.claimed||job.id!==jobId||job.claimed!==kbId||Date.now()>=job.expiresAt)bad('expired');
    return job;
  }
  permit(data){
    const job=this.active(data);
    if(job.op!=='commit'||job.permitted||job.preview.guard!==data.guard)bad('not_permitted');
    job.permitted=true;
    return {ok:true};
  }
  finish(data){
    const job=this.active(data),r=data.result;
    const auxiliaryLeafCount=r?.auxiliaryLeafCount??0;
    const error=()=>job.finish({error:job.permitted?'unverified':'sdk_unavailable'});
    if(r?.error)job.finish({error:failures.has(r.error)?r.error:job.permitted?'unverified':'sdk_unavailable'});
    else if(!validHash(r?.guard)||!Number.isSafeInteger(r.cardCount)||r.cardCount<0||
            !Number.isSafeInteger(auxiliaryLeafCount)||auxiliaryLeafCount<0||r.remCount+auxiliaryLeafCount>MAX_NODES||
            r.remCount!==job.plan.nodes.length||!Array.isArray(r.parents)||r.parents.length!==job.plan.ids.length||
            !r.parents.every(x=>x===null||id(x))||typeof r.unchanged!=='boolean')error();
    else{
      const stats={kbId:job.claimed,parents:r.parents,remCount:r.remCount,cardCount:r.cardCount,
        auxiliaryLeafCount,unchanged:r.unchanged};
      if(job.op==='preview'){
        const previewId=randomUUID(),deadline=Date.now()+this.times.ttlMs;
        this.previews.set(previewId,{...stats,guard:r.guard,plan:job.plan,panes:job.panes,deadline});
        job.finish({...stats,previewId,expiresAt:new Date(deadline).toISOString()});
      }else if(r.verified!==true||r.guard!==job.preview.guard||r.cardCount!==job.preview.cardCount||
               auxiliaryLeafCount!==job.preview.auxiliaryLeafCount||
               !same(r.parents,job.preview.parents)||r.unchanged!==job.preview.unchanged||
               (!job.permitted&&!r.unchanged))error();
      else job.finish({...stats,verified:true});
    }
    return {ok:true};
  }
  close(){
    this.closed=true;
    for(const r of this.readers)r.finish(null);
    this.job?.finish({error:this.job?.permitted?'unverified':'cancelled'});
    this.previews.clear();
  }
}

export async function moveRequest(bridge,owner,req,path,data,signal){
  if(['poll','result','permit'].includes(path)){
    const runtime=owner.byKb?owner.byKb.get(data.kbId):owner;
    if(!runtime||!id(data.kbId))bad('kb_changed');
    const binding=runtime.config.kbId??(await runtime.state()).kbId;
    if(binding!==data.kbId)bad('kb_changed');
    if(path==='poll')return bridge.poll(data,signal);
    return path==='permit'?bridge.permit(data):bridge.finish(data);
  }
  if(!bridge.clientAllowed(req))bad('not_permitted');
  if(path==='status')return {enabled:true,reader:Date.now()-bridge.lastSeen<30000,busy:!!bridge.job};
  if(path==='resolve'){
    const p=bridge.get(data.previewId);
    return {kbId:p.kbId,ids:p.plan.ids,target:p.plan.target,position:p.plan.position};
  }
  if(path==='start')return bridge.start(data,signal);
  bad('invalid_request');
}
