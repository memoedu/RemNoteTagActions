import {digest,id} from './io.mjs';

export const MAX_ROOTS=50;
export const MAX_NODES=2500;
export const bad=code=>{throw Error(code);};
export const validIds=(list,max=MAX_ROOTS)=>Array.isArray(list) && list.length>0 &&
  list.length<=max && list.every(id) && new Set(list).size===list.length;

export function validateTarget({ids,target,position}) {
  if(!validIds(ids)||!id(target)||!['top','bottom'].includes(position))bad('invalid_request');
  if(ids.includes(target))bad('cycle');
}

// The Desktop MCP renders physical nodes with a three-space indent. A reference
// in the text (including a backlink) is never an instruction to move its target.
function outline(doc,rootId) {
  if(!doc||doc.document_id!==rootId||typeof doc.raw_document_text!=='string'||
     doc.truncated||doc.is_truncated)bad('incomplete');
  const body=doc.raw_document_text.split(/^## Rem Reference Backlinks\s*$/m)[0].trimEnd();
  const tree=[],parents=[],seen=new Set();
  let continuation=null;
  for(const line of body.split(/\r?\n/)){
    if(!line.trim())continue;
    const end=line.match(/ — Rem:<rem>([\w-]+)<\/rem>\s*$/);
    if(!end){
      if(line.includes(' — Rem:<rem>'))bad('incomplete');
      continuation??=line;
      continue;
    }
    const indent=(continuation??line).match(/^ */)[0].length/3;
    continuation=null;
    const key=end[1];
    if(!id(key)||seen.has(key)||!Number.isInteger(indent)||indent>parents.length||
       (tree.length===0?(key!==rootId||indent!==0):indent===0))bad('incomplete');
    parents.length=indent;
    tree.push([key,parents.at(-1)??null]);
    parents.push(key);seen.add(key);
  }
  if(!tree.length||continuation!==null)bad('incomplete');
  const title=String(doc.title??'').replace(/\s+/g,' ').slice(0,100);
  return {tree,title,hash:digest({body,tags:doc.document_tags??[]})};
}

export function buildPlan(documents,selection){
  const {ids,target,position}=selection;
  validateTarget(selection);
  const docs=new Map(documents.map(d=>[d.document_id,d]));
  const destination=outline(docs.get(target),target);
  const nodes=[],seen=new Set(),roots=[];
  for(const source of ids){
    const {tree,title,hash}=outline(docs.get(source),source);
    if(tree.length+nodes.length>MAX_NODES)bad('too_large');
    for(const [key,parent] of tree){
      if(key===target)bad('cycle');
      if(seen.has(key))bad('overlap');
      seen.add(key);nodes.push([key,parent]);
    }
    roots.push({id:source,title,hash,remCount:tree.length});
  }
  // Only the IDs, shapes and digests cross the authenticated plugin bridge.
  const direct=destination.tree.filter(([,p])=>p===target).map(([key])=>key);
  const keep=direct.filter(x=>!ids.includes(x));
  const desired=position==='top'?[...ids,...keep]:[...keep,...ids];
  return {
    plan:{ids,target,position,nodes,visibleChildren:direct,targetChildren:digest(direct),
      content:digest([roots.map(r=>r.hash),destination.hash])},
    roots,destination:{id:target,title:destination.title},direct,desired
  };
}

export function validatePlan(plan){
  validateTarget(plan);
  if(!Array.isArray(plan.nodes)||!plan.nodes.length||plan.nodes.length>MAX_NODES||
    ![plan.content,plan.targetChildren].every(x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x)))bad('invalid_request');
  if(!Array.isArray(plan.visibleChildren)||!plan.visibleChildren.every(id)||
    new Set(plan.visibleChildren).size!==plan.visibleChildren.length||
    digest(plan.visibleChildren)!==plan.targetChildren)bad('invalid_request');
  const seen=new Set(),roots=[];
  for(const pair of plan.nodes){
    if(!Array.isArray(pair)||pair.length!==2)bad('invalid_request');
    const [key,parent]=pair;
    if(!id(key)||key===plan.target||seen.has(key))bad('invalid_request');
    if(parent===null)roots.push(key);
    else if(!seen.has(parent))bad('invalid_request');
    seen.add(key);
  }
  if(JSON.stringify(roots)!==JSON.stringify(plan.ids))bad('invalid_request');
}

export function matchesReadback(before,after) {
  return digest(before.desired)===digest(after.direct) &&
    digest(before.roots)===digest(after.roots) &&
    digest(before.plan.nodes)===digest(after.plan.nodes);
}
