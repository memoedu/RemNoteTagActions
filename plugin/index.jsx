import {declareIndexPlugin,WidgetLocation} from '@remnote/plugin-sdk';
import {request} from './api.mjs';
import {trigger} from './action.mjs';
import {startMoveWorker} from './move-worker.mjs';
import {captureTarget} from './selection.mjs';
let stopMoves;
declareIndexPlugin(async plugin=>{
  const {actions,moveNotes}=await request('/api/actions');
  await plugin.storage.setSession('tag-actions.rules',actions);
  // Native sidebar registration adapted from remnote-chat, commit 8ab2c4fe (MIT).
  await plugin.app.registerWidget('sidebar',WidgetLocation.RightSidebar,{dimensions:{height:'auto',width:'100%'},widgetTabIcon:globalThis.__RNTA_ORIGIN+'/chat.svg'});
  await plugin.app.registerWidget('header',WidgetLocation.PaneHeader,{dimensions:{width:actions.length>1?100:72,height:32}});
  await plugin.app.registerWidget('menu',WidgetLocation.Popup,{dimensions:{width:280,height:Math.min(420,60+actions.length*44)}});
  const commands=[];
  await plugin.app.registerCommand({id:'open-tag-actions-chat',name:'打开 RemNote 助手',action:()=>plugin.window.openWidgetInRightSidebar('sidebar')});
  if(moveNotes){
    await plugin.app.registerCommand({id:'move-selected-notes',name:'移动所选笔记…',
      description:'把选区带入右侧助手，填写目标后再提交。',action:async()=>{
        try{
          const capture=await captureTarget(plugin);
          await plugin.window.openWidgetInRightSidebar('sidebar',{capture:{...capture,intent:'move'}});
          await plugin.app.toast('已打开助手。请核对选区，输入“移动到”并写明目标文档或章节。');
        }catch(error){await plugin.app.toast(error.message);}
      }});
    commands.push('move-selected-notes');
  }
  for(const action of actions) {
    const commandId=`tag-action-${action.id}`;
    await plugin.app.registerCommand({id:commandId,name:`标签处理：${action.label}`,keyboardShortcut:action.shortcut,description:'处理光标所在或选中的节点',action:async()=>{
      try {const r=await trigger(plugin,action);await plugin.app.toast(`已提交 ${r.accepted.length} 个节点`);}
      catch(error){await plugin.app.toast(error.message);}
    }});
    commands.push(commandId);
  }
  const report=async()=>{try{
    for(const action of actions)if(!await plugin.rem.findOne(action.triggerTagId))throw Error('请切回绑定的知识库');
    await request('/api/plugin',{version:'0.5.0',commands,headerRegistered:true,sidebarRegistered:true,kbId:(await plugin.kb.getCurrentKnowledgeBaseData())._id});
  }catch(e){await plugin.storage.setSession('tag-actions.connectionError',e.message);}};
  await report();
  stopMoves?.();
  if(moveNotes)stopMoves=startMoveWorker(plugin);
},async plugin=>{stopMoves?.();await plugin.app.unregisterWidget('header',WidgetLocation.PaneHeader);await plugin.app.unregisterWidget('menu',WidgetLocation.Popup);await plugin.app.unregisterWidget('sidebar',WidgetLocation.RightSidebar);});
