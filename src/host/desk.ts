import {isDeepStrictEqual} from 'node:util'
import {customizationOf} from '../shared/customization.ts'
import type {SyncClient,PlainMessage} from '../app/sync/index.ts'
import type {ChatState} from '../cloud/chat/types.ts'
import type {Store} from '../kernel/store/index.ts'
import {ProjectAutomation} from '../app/automation/index.ts'
import {callsByName,mayOfferWorkers} from '../app/automation/manager-intent.ts'
import {AgentTemplates} from './agent-templates.ts'
import {AgentProfiles} from './agent-profiles.ts'
import {capabilityGroups,workerAbilities} from './agent-capabilities.ts'
import {mcpCatalog} from './mcp-market/index.ts'
import {embeddingInfo} from './embeddings.ts'
import {Rooms,isProject} from './rooms.ts'
import {ReadReceipts} from './read-receipts.ts'
import {ChatSends} from './chat-sends.ts'
import {DirectoryOutbox} from './directory-outbox.ts'
import {displayCards,setLocalPortrait} from './agent-avatars.ts'
import {Intelligence,TaskModelError} from './intelligence.ts'
import {promptNotice} from './prompts.ts'
import {attachmentEvidence,inlineAssignment} from './attachments.ts'
import {forward} from './forward.ts'
import {HostOutbound} from './outbound.ts'
import {HostDuplicates} from './duplicates.ts'
import {dutyReview} from './duty-review.ts'
import {managerAnswers} from './manager-answer.ts'
import {managerReview} from './manager-review.ts'
import {reviewBundle} from './review-evidence.ts'
import {missingResearch} from './research-review.ts'
import {SystemRoles} from './system-roles.ts'
import type {SystemRoleDetail} from '../shared/system-roles.ts'
import {TaskFlows,flowEvent,flowStep,type FlowKey} from './task-flow.ts'
import type {TaskFlowIndexEntry} from '../shared/task-flow.ts'
import {RoleFeedback} from './role-feedback.ts'
import {isTaskReply,postTaskTurn} from './task-dialogue.ts'
import {suggestPlan} from './plan-draft.ts'
import {HostTemporary} from './temporary.ts'
import {recoveryInventory} from './recovery-inventory.ts'
import {backupRestore,cancelBackupRestore} from './backup-restore.ts'
import {backupLimits} from './backup-expiry.ts'
import {identityNotices} from './identity-notice.ts'
import {pendingMessages,reconcileClosed} from './pending-close.ts'
import {postProjectMessage} from './manager-post.ts'
import {ProjectInbox} from './project-inbox.ts'
import {projectReceipt} from './project-receipts.ts'
import {TaskModels} from './task-model.ts'
import {HostPatches} from './patches.ts'
import {HostFileText} from './file-text.ts'
import {HostWorkbookCandidates} from './workbook-candidates.ts'
import {HostSchedules} from './schedules.ts'
import {HostInvitations} from './invitations.ts'
import {MemoryLibrary} from './library.ts'
import {annotateImpacts} from './impact.ts'
import {HostControl} from './control.ts'
import {Learning} from './learning.ts'
import {Partners} from './partners.ts'
import type {Agent,AppState,Input,Message,Settings} from '../shared/api.ts'
import {digest,exportCSV,id,integer,logEvent,pageLog,record,saveSettings,settings,string,validateCustomization,validateSettings,workLog,type Installation} from './config.ts'
import {UserError} from './http.ts'
import {KnowledgeSync} from './knowledge-sync/index.ts'
import {hasModelBinding,modelConnection,saveModelBinding} from './model-connection.ts'
import {configureModel} from './model-setup.ts'
import {editModels,modelCatalog} from './model-catalog.ts'
import {ModelTests} from './model-test.ts'
import {reconnectText} from './model-progress.ts'
import {activeModelRole,modelSelection} from '../shared/model-catalog.ts'
import {Featured} from './featured/index.ts'
import {featuredTools} from '../shared/featured-tools.ts'
import {localEdits,localLookups} from '../shared/interactive-actions.ts'

export const networkError=(e:unknown)=>e instanceof Error && /^(CLOUD_(UNAVAILABLE|RESULT_UNKNOWN|BUSY|TIMEOUT)|SYNC_OFFLINE)$/.test(e.message)
const historyLocked=(e:unknown)=>e instanceof Error&&/^(CHAT_IDENTITY_STALE|CHAT_IDENTITY_UNVERIFIED|SYNC_IDENTITY_CONFIRMATION_REQUIRED|SYNC_IDENTITY_MISMATCH|SYNC_KEY_UNAVAILABLE)$/.test(e.message)
const commandLabel:Record<string,string>={
  create:'新建会话','agent.create':'创建智能体','settings.save':'修改设置','memory.save':'保存记忆',
  'memory.delete':'删除记忆','knowledge.add':'精读资料','knowledge.remove':'移除资料','project.direct':'指派工作',
  'project.setPlanReview':'设置计划审批','project.approvePlan':'批准计划','project.rejectPlan':'拒绝计划',
  'project.plan':'发布计划','project.accept':'验收候选','project.retryReview':'重试管理员审核','project.deliver':'另存到工作区','project.close':'项目结项',
  'project.revise':'修订成果','project.reply':'回复任务并继续','project.pause':'暂停任务','project.resume':'继续任务','project.retry':'重试任务',
  'prompt.save':'启用提示词','friend.respond':'处理好友申请','control.pause':'申请暂停','control.takeover':'确认接管',
  'task.model':'调整单个任务模型',
  'task.prompt.switch':'切换单个任务提示词',
  'project.abandonCreate':'停止核对待定创建',
  'projectReceipt.confirm':'群主核对外部操作回执',
  'project.reassign':'改派任务',
  'components.replace':'切换本群记忆和调度组件',
  'control.rebuildManager':'重建本群管理员',
  'control.abandonTakeover':'放弃本次接管','control.adoptProgress':'保留本机记录并采用已同步进度',
  'project.preauthorize':'确认本群自动交付目录','project.revokeDelivery':'撤销本群自动交付',
}
type SendIntent = Pick<ReturnType<Rooms['room']>,'revision'|'membershipId'> & {
  conversationId:string,questionTaskId?:string,background?:boolean,
  order?:number,autoSync?:true,syncIssue?:string,
}
const chatActions=['friend.','agent.','group.','collaboration.']

/** One authenticated local account. Remote state is always rechecked before handing a command to a worker. */
export class Desk {
  readonly #client:SyncClient
  readonly #db:Store
  readonly #install:Installation
  readonly #self:string
  readonly #jobs=new Map<string,{message:Message,job:Promise<void>}>()
  readonly #outbound:HostOutbound
  readonly #templates:AgentTemplates
  readonly #profiles:AgentProfiles
  readonly #roles:SystemRoles
  readonly #flows:TaskFlows
  readonly #feedback:RoleFeedback
  readonly #stopDrafts=new AbortController()
  readonly #modelTests=new ModelTests()
  #modelPort!:NonNullable<Installation['modelPort']>
  #settings:Settings
  #rooms!:Rooms
  #directoryOutbox!:DirectoryOutbox
  #brain!:Intelligence
  #featured!:Featured
  #control!:HostControl
  #patches!:HostPatches
  #fileText!:HostFileText
  #workbooks!:HostWorkbookCandidates
  #duplicates!:HostDuplicates
  #temporary!:HostTemporary
  #models!:TaskModels
  #schedules!:HostSchedules
  #invitations!:HostInvitations
  #automation!:ProjectAutomation
  #manager!:ReturnType<typeof managerAnswers>
  #inbox!:ProjectInbox
  #library!:MemoryLibrary
  #knowledgeSync!:KnowledgeSync
  #learning!:Learning
  #partners!:Partners
  #live=true
  #online=true
  #connectionGeneration=0
  #revision=1
  #seen=0
  #updatedAt=0
  #notice?:string
  #timer?:ReturnType<typeof setInterval>
  #relayWake?:ReturnType<typeof setTimeout>
  #background?:Promise<void>
  #sync?:Promise<void>
  readonly #directoryWrites=new Map<string,Promise<unknown>>()
  readonly #backfill=new Map<string,Promise<void>>()
  readonly #receipts=new ReadReceipts({
    current:roomId=>{
      if(!this.#live)return null
      if(!this.#online)return undefined
      const room=this.#rooms.state.conversations.find(r=>r.id===roomId)
      if(!room||!room.memberIds.includes(this.#self)||room.staleMemberIds?.includes(this.#self))return null
      return {membershipId:room.membershipId,visibleSeq:this.#client.visibleSeq(room),cursor:this.#client.cursor(room.id),readSeq:room.readSeq}
    },
    send:async(roomId,seq,membershipId)=>{
      const receipt=await this.#client.markRead(roomId,seq).catch(error=>{
        if(this.#live&&networkError(error)){
          const current=this.#rooms.state.conversations.find(r=>r.id===roomId)
          if(current?.membershipId===membershipId){this.#rooms.read(current,seq);this.invalidate()}
        }
        throw error
      })
      if(!this.#live)return
      const room=this.#rooms.state.conversations.find(r=>r.id===roomId)
      if(!room||room.membershipId!==membershipId||receipt.membershipId!==membershipId)return
      if(receipt.lastSeq===room.lastSeq&&receipt.revision===room.revision&&receipt.readSeq>=room.readSeq){
        room.readSeq=receipt.readSeq
        room.unread=receipt.unread
      }
      this.invalidate()
    },
  })
  #started=false
  constructor(client:SyncClient,install:Installation){
    this.#client=client
    this.#install=install
    this.#self=client.session.accountId
    this.#db=client.store
    this.#flows=new TaskFlows(this.#db,this.#self,install.deviceId,install.master)
    this.#feedback=new RoleFeedback({
      store:this.#db,accountId:this.#self,deviceId:install.deviceId,master:install.master,
      available:install.mode==='remote',
      send:async input=>{
        if(!this.#live||!this.#started||!this.#online||install.mode!=='remote'||
          client.session.accountId!==this.#self||client.session.deviceId!==install.deviceId||
          !client.session.trusted||client.session.locked)throw new Error('CLOUD_UNAVAILABLE')
        return client.call('feedback.submit',input)
      },
    })
    this.#roles=new SystemRoles(this.#db,this.#self,install.deviceId,install.master,detail=>{
      if(!this.#live||install.mode!=='remote')return
      const session=client.session
      if(session.trusted&&!session.locked&&session.accountId===this.#self&&session.deviceId===install.deviceId)
        this.#feedback.accept(detail)
    })
    this.#outbound=new HostOutbound(this.#db,this.#self)
    this.#settings=settings(this.#db,install,this.#self)
    const current=()=>this.#db.get<Settings>('app.settings','current')?.model??this.#settings.model
    this.#templates=new AgentTemplates(this.#db,this.#self,revision=>client.call('chat.templates',{revision}))
    this.#profiles=new AgentProfiles(this.#db,install,this.#self,this.#templates,
      ()=>modelCatalog(this.#db,install,this.#self,current()),current,actor=>this.#capabilityGroups(actor))
  }

  #managerRoom(actorId:string) {
    return this.#rooms.state.conversations.find(r=>isProject(r)&&r.managerId===actorId&&
      r.ownerId===this.#self&&r.memberIds.includes(this.#self)&&r.agentIds.includes(actorId)&&
      !r.asAgentId&&!r.staleMemberIds?.length)?.id
  }
  #editableActor(actorId:unknown) {
    const actor=this.#rooms.state.agents.find(a=>a.id===actorId&&a.ownerId===this.#self)
    if(!actor||actor.manager&&(actor.shared||!this.#managerRoom(actor.id)))
      throw new UserError('请选择自己的智能体或本群当前的管理员')
    return actor
  }
  #capabilityGroups(actor?:Agent) {
    return capabilityGroups(actor,{
      offers:mcpCatalog, installed:actor?this.#brain.market.installedFor(actor.id):[],
      local:actor&&!actor.manager?this.#brain.connectors.list():[],
      skills:actor&&!actor.manager?this.#learning.list():[],
      scopeName:scope=>scope===this.#self?'本人私聊':this.#rooms.state.conversations.find(r=>r.id===scope)?.title??'项目',
    })
  }
  #allows(actorId:string,key:string) {
    if(!this.#live)return false
    const actor=this.#rooms.state.agents.find(a=>a.id===actorId&&a.ownerId===this.#self)
    return !!actor&&(!actor.manager||!actor.shared&&!!this.#managerRoom(actorId))&&this.#profiles.allows(actor,key)
  }
  /** An original group-owner request may use the group's scheduling policy.
   * No attachments, forwarded material, other people's cards or private
   * instructions are inherited. Re-read the same admission before dispatch. */
  #managerCandidates(group:string,manager:string,messageId:string,text:string) {
    if(!this.#allows(manager,'delegate')||this.#managerRoom(manager)!==group)return
    const room=this.#rooms.room(group)
    if(!mayOfferWorkers(text,room.memberIds.length>1))return
    let message:PlainMessage
    try { message=this.#rooms.deliveredMessage(room,messageId) } catch { return }
    if(message.senderId!==this.#self||message.agentId||message.mode!=='message'||message.data||
       message.attachmentIds?.length||message.revision!==room.revision||message.text!==text)return
    const members=this.#rooms.state.agents.filter(a=>!a.manager&&room.agentIds.includes(a.id))
    const named=members.filter(a=>callsByName(text.trim(),a.name))
    if(named.length>1)return []
    return (named.length?named:members).filter(a=>
      this.#canRun(a.id,group)&&this.#allows(a.id,'acceptDelegation')).flatMap(a=>{
      const abilities=workerAbilities(text,mcpCatalog,this.#brain.market.installedFor(a.id),
        key=>this.#profiles.allows(a,key))
      return abilities?[{id:a.id,name:a.name,role:a.role,abilities}]:[]
    })
  }

  async start(initial?:ChatState) {
    const client=this.#client
    const state=initial??await client.refresh()
    const rooms=this.#rooms=new Rooms(client,state,this.#install.master)
    this.#directoryOutbox=new DirectoryOutbox(rooms,{
      valid:()=>this.#live&&this.#started&&this.#self===client.session.accountId,
      online:()=>this.#online,networkError,changed:()=>this.invalidate(),
      publish:(action,input)=>this.#changeDirectory(action,input),
      validateAgent:input=>{this.#profiles.creation(input)},
    })
    this.#profiles.pin(state.agents)
    const port=this.#modelPort=modelConnection(this.#db,this.#install,this.#self,()=>
      this.#db.get<Settings>('app.settings','current')?.model??this.#settings.model)
    this.#featured=new Featured({model:port,systemRoles:this.#roles,settings:()=>this.#settings,online:()=>this.#live&&this.#online})
    const capability=(actorId:string,key:string)=>this.#allows(actorId,key)
    const localAccess=()=>this.#live&&(this.#online||this.#client.canAskOffline())
    this.#library=new MemoryLibrary(client,rooms,{systemRoles:this.#roles,
      specialPrompt:workId=>this.#brain.prompts.special('memory',workId),settings:()=>this.#settings,fetch:port.fetch,credential:port.credential})
    this.#learning=new Learning(this.#db,{accountId:this.#self,settings:()=>this.#settings,agents:()=>rooms.state.agents,
      systemRoles:this.#roles,capability,localAccess,
      origin:reference=>this.#featured.origin(reference),
      fetch:port.fetch,credential:port.credential,timeoutMs:port.timeoutMs,
      inlineAssignment:(conversationId,actorId,messageId,title)=>
        inlineAssignment(rooms,{conversationId,actorId,messageId},title),
      canRun:(agent,scope)=>this.#canRun(agent,scope),
      canUse:(agent,scope)=>scope===this.#self||this.#online&&rooms.state.conversations.some(r=>isProject(r)&&r.id===scope&&
        r.ownerId===this.#self&&r.agentIds.includes(agent))})
    this.#models=new TaskModels(this.#db,this.#self,this.#install)
    const ownProject=(id:string)=>{
      const room=rooms.state.conversations.find(r=>r.id===id)
      if(!room||!isProject(room)||room.asAgentId||room.ownerId!==this.#self||
         !room.memberIds.includes(this.#self)||room.staleMemberIds?.length)return false
      if(room.kind==='project')return true
      return rooms.state.conversations.some(r=>r.id===room.parentId&&r.kind==='project'&&r.ownerId===this.#self&&
        !r.asAgentId&&!r.staleMemberIds?.length&&r.memberIds.includes(this.#self))
    }
    this.#brain=new Intelligence(this.#db,{
      taskModels:this.#models,
      systemRoles:this.#roles,
      learning:this.#learning,capability,localAccess,
      online:()=>this.#live&&this.#online&&client.session.trusted&&!client.session.locked,
      managerRoom:actorId=>this.#managerRoom(actorId),
      canUseProjectInstructions:(actorId,scopeId,taskId)=>{
        if(!client.session.trusted||client.session.locked||!ownProject(scopeId))return false
        return this.#automation.runningLocalTask(scopeId,taskId,actorId)
      },
      installScope:conversationId=>{
        const room=rooms.state.conversations.find(r=>r.id===conversationId)
        if(!room||room.ownerId!==this.#self||room.asAgentId||room.staleMemberIds?.length)return
        if(room.kind==='ai'&&room.agentIds.length===1&&room.memberIds.length===1&&rooms.state.agents.some(a=>
          a.id===room.agentIds[0]&&a.ownerId===this.#self&&!a.manager)){
          return JSON.stringify(['ai',room.id,room.membershipId,room.agentIds[0]])
        }
        if(!isProject(room))return
        const root=room.parentId?rooms.state.conversations.find(r=>r.id===room.parentId):room
        if(!root||root.kind!=='project'||root.ownerId!==this.#self||root.asAgentId||root.staleMemberIds?.length||
          this.#automation.view(root.id)?.status!=='active'||
          (root!==room&&this.#automation.view(room.id)?.status!=='active'))return
        return JSON.stringify(['project',root.id,root.membershipId])
      },
      canProvideTools:({actorId,conversationId,taskId,requestId})=>{
        const room=rooms.state.conversations.find(item=>item.id===conversationId)
        if(!room||room.ownerId!==this.#self||room.asAgentId||room.staleMemberIds?.length||
          !room.agentIds.includes(actorId)||!this.#live||!this.#online||!client.session.trusted||client.session.locked)return false
        if(room.kind==='ai'&&!taskId){
          return room.agentIds.length===1&&room.memberIds.length===1&&client.recent(room.id,500).some(row=>
            row.id===requestId&&row.senderId===this.#self&&!row.agentId&&row.mode!=='forward'&&row.revision===room.revision)
        }
        if(!isProject(room)||!taskId||!this.#canRun(actorId,room.id))return false
        const project=this.#automation.view(room.id)
        return project?.status==='active'&&project.tasks.some(t=>t.id===taskId&&t.assigneeId===actorId&&t.status==='running')
      },
      profiles:this.#profiles,
      publicSkills:this.#featured.skills,
      modelPort:port,
      attachment:input=>attachmentEvidence(rooms,input,()=>capability(input.actorId,'materials')),
      accountId:this.#self,deviceId:this.#install.deviceId,settings:()=>this.#settings,agents:()=>rooms.state.agents,
      regenerationEnabled:()=>customizationOf(this.#savedSettings()).autoRegenerate,
      authorizeGeneration:scope=>this.#control.authorize(scope,'generate'),
      auditRoom:scopeId=>rooms.state.conversations.find(r=>r.id===scopeId),
      canRun:(actor,scope)=>this.#canRun(actor,scope),
      suggestions:(actor,scope,text,tuning)=>this.#learning.suggest(actor,scope,text,tuning),
      memoryBasis:scope=>this.#library.basis(scope),
      memory:async (scope,query,limit)=>{
        if(scope!==this.#self&&!rooms.state.conversations.some(c=>c.id===scope&&isProject(c)))return []
        return this.#library.search(scope,query,limit)
      },
    })
    await this.#brain.start()
    this.#knowledgeSync=new KnowledgeSync(client,this.#brain.knowledge)
    this.#duplicates=new HostDuplicates(this.#db,{
      systemRoles:this.#roles,
      accountId:this.#self,settings:()=>this.#settings,modelPort:port,
      authorize:id=>this.#control.authorize(id,'generate'),
      canRun:id=>this.#live&&this.#online&&this.#control.status(id).canRun&&
        rooms.state.conversations.some(r=>r.id===id&&isProject(r)&&r.ownerId===this.#self&&!r.asAgentId&&!r.staleMemberIds?.length)&&
        this.#automation.view(id)?.status==='active',
      invalidate:()=>{if(this.#live)this.invalidate()},
    })
    const managerAccess={
      systemRoles:this.#roles,
      settings:()=>this.#settings,
      authorize:(id:string)=>this.#control.authorize(id,'generate'),
      canRun:(id:string,manager:string)=>this.#live&&this.#online&&this.#control.status(id).canRun&&
        rooms.state.conversations.some(r=>r.id===id&&isProject(r)&&r.ownerId===this.#self&&r.managerId===manager&&
          !r.asAgentId&&!r.staleMemberIds?.length&&r.memberIds.includes(this.#self)&&r.agentIds.includes(manager))&&
        rooms.state.agents.some(a=>a.id===manager&&a.ownerId===this.#self&&!!a.manager&&!a.shared),
    }
    this.#manager=managerAnswers(this.#db,{...managerAccess,port,capability,market:this.#brain.market,signal:this.#stopDrafts.signal})
    const review=managerReview(this.#db,{...managerAccess,modelPort:port})
    this.#automation=new ProjectAutomation(this.#db,{
      onFlow:(room,task,event)=>this.#flows.run(this.#flowKey(room,task),()=>flowEvent(event)),
      settings:()=>this.#savedSettings(),
      accountId:this.#self,workspace:this.#settings.workspace,
      pendingMessages:groupIds=>pendingMessages(rooms,groupIds),
      onTaskAssigned:(groupId,taskId,agentId)=>{
        const actor=rooms.state.agents.find(a=>a.id===agentId)
        if(!actor||!this.#canRun(agentId,groupId))throw new UserError('请重新确认本项目执行者的授权')
        const workId=this.#models.key(groupId,taskId)
        this.#brain.prompts.pinTask(workId,actor)
        if(ownProject(groupId))this.#profiles.pinProjectRole(workId,actor)
      },
      onReassign:(groupId,taskId,_previous,next)=>{
        const room=rooms.room(groupId)
        const actor=rooms.state.agents.find(a=>a.id===next&&a.ownerId===this.#self&&!a.manager)
        if(!this.#online||!this.#live||room.asAgentId||room.ownerId!==this.#self||!isProject(room)||
           room.staleMemberIds?.length||!room.agentIds.includes(next)||!actor){
          throw new UserError('请重新确认本项目执行者的授权')
        }
        this.#models.clearAssignment(groupId,taskId)
        if(ownProject(groupId))this.#profiles.pinProjectRole(this.#models.key(groupId,taskId),actor)
      },
      onRevision:(groupId,previous,next)=>{
        this.#models.inheritAssignment(groupId,previous,next)
        const from=this.#models.key(groupId,previous),to=this.#models.key(groupId,next)
        this.#brain.prompts.inheritTask(from,to)
        if(ownProject(groupId))this.#profiles.inheritProjectRole(from,to)
      },
      taskModelRevision:(groupId,taskId)=>this.#models.revision(groupId,taskId,this.#settings),
      restoreTaskModel:(groupId,taskId,revision,reassigned)=>this.#models.restore(groupId,taskId,revision,reassigned,this.#settings),
      taskPromptRefs:(groupId,taskId)=>this.#brain.prompts.exportTask(this.#models.key(groupId,taskId)),
      restoreTaskPrompts:(groupId,taskId,refs)=>this.#brain.prompts.restoreTask(this.#models.key(groupId,taskId),refs),
      reviewDuplicates:(scheduler,round)=>this.#duplicates.review(scheduler,round),
      reviewClarifications:dutyReview(this.#db,{...managerAccess,modelPort:port}),
      ...(this.#install.managerReview&&{
        reviewCandidate:input=>this.#flows.run(this.#flowKey(input.conversationId,input.taskId),()=>
          flowStep({kind:'review',title:'审核候选稿',actor:'AI 管理员',actorId:input.managerId,note:input.version},()=>review(input),
            result=>result.decision==='revise'?{status:'revising',note:'要求修改后再审'}:
              result.decision==='clarify'?{status:'waiting',note:'需要补充信息'}:{status:'succeeded',note:'建议交付'})),
        missingEvidence:missingResearch,
        reviewEvidence:input=>reviewBundle(this.#db,{...input,accountId:this.#self,deviceId:this.#install.deviceId}),
        canReview:managerAccess.canRun,
        reviewError:(error:unknown)=>error instanceof UserError?error.message:undefined,
        onReviewed:(roomId:string,taskId:string,version:string,runId?:string)=>{
          if(!this.#live)return
          this.invalidate()
          this.#temporary.finishTask(roomId,taskId)
          const project=this.#automation.view(roomId)
          const task=project?.tasks.find(t=>t.id===taskId)
          if(project&&task?.version===version){
            const room=rooms.state.conversations.find(r=>r.id===roomId)
            if(room)logEvent(this.#db,'管理员审核','已交付',room.title,taskId,room.managerId,roomId,room.membershipId)
            void this.#flows.run(this.#flowKey(roomId,taskId),()=>
              this.#learning.observe(project,task,'accepted',runId)).catch(()=>{
              if(this.#live)this.#notice='任务已交付，经验整理待复核'
            })
          }
        },
      }),
      answerManager:input=>this.#flows.run(this.#flowKey(input.conversationId,input.messageId,true),()=>
        flowStep({kind:'assignment',title:'理解群内需求',actor:'AI 管理员',actorId:input.managerId},()=>this.#manager.answer(input),
          answer=>answer?{status:'succeeded'}:{status:'interrupted'})),
      managerCandidates:(...args)=>this.#managerCandidates(...args),
      authorize:(roomId,kind)=>this.#control.authorize(roomId,kind),
      checkpoint:async roomId=>{
        const synced=await this.#control.checkpoint(roomId)
        if(!synced&&this.#live)this.#notice='本机已保存操作，项目进度尚待同步。换机前请核对原设备。'
        return synced
      },
      basis:roomId=>this.#library.basis(roomId),
      impact:(id,tasks,bases,previous)=>annotateImpacts(this.#library,id,tasks,bases,previous),
      partnerGrant:(roomId,grantId)=>this.#partners.partnerGrant(roomId,grantId),
      projectGrants:id=>this.#partners.projectGrants(id),
      revokeProjectGrants:async(id,grants)=>{await this.#partners.revokeProjectGrants(id,grants);this.invalidate()},
      finishPartner:async(roomId,grantId)=>{await this.#partners.finishPartner(roomId,grantId);this.invalidate()},
      generate:({conversationId,agentId,prompt,taskId,runId,signal,sourceMessageId,inlineTitle,recovery})=>
        this.#flows.run(this.#flowKey(conversationId,taskId),()=>
          flowStep({kind:'run',title:'执行任务',actorId:agentId,actor:rooms.state.agents.find(a=>a.id===agentId)?.name},()=>
        this.#brain.answer({scopeId:conversationId,actorId:agentId,
          toolGoal:inlineTitle??this.#automation.view(conversationId)?.tasks.find(t=>t.id===taskId)?.title,
          prompt:this.#settings.model.provider==='demo'&&inlineTitle&&/^(?:统计字数|字数统计|统计字符)[：: ]+[\s\S]+/u.test(inlineTitle)?inlineTitle:prompt,
          taskId,requestId:runId,sourceMessageId},signal,recovery&&sourceMessageId&&inlineTitle?{
            authorize:recovery.authorize,
            current:()=>recovery.current()&&inlineAssignment(rooms,{conversationId,actorId:agentId,messageId:sourceMessageId},inlineTitle),
          }:undefined))),
      onGenerated:(scope,taskId,version)=>{
        try {
          const project=this.#automation.view(scope)
          if(project)this.#flows.run(this.#flowKey(scope,taskId),()=>this.#learning.assess(project,taskId,version))
        } catch { this.#notice='候选稿已保存，经验整理待复核' }
      },
      generationError:error=>error instanceof TaskModelError?error.message:error instanceof UserError&&
        /附件|^本任务授权的模型服务已变化|^接管后请明确选择本任务|^资料发生变化/.test(error.message)?error.message:undefined,
      publicScope:id=>this.#inbox.scope(id),
      handlingRequest:(room,task,actor)=>this.#brain.market.handling(room,task,actor),
      beginProgress:demand=>{
        const finish=this.#roles.begin('manager',{operation:'查询项目进度',kind:'local',demand})
        return (ok,response)=>finish(ok?'succeeded':'failed',response)
      },
      postTaskTurn:turn=>this.#flows.run(this.#flowKey(turn.conversationId,turn.taskId),()=>
        flowStep({kind:turn.kind==='answer'?'delivery':'request',title:turn.kind==='answer'?'答复发送到群聊':'回群追问',note:'核对原消息、收件范围和发送回执'},async()=>{
        if(!this.#canRun(turn.agentId,turn.conversationId)||this.#install.modelPort?.material)return
        const assigned=this.#automation.managerAssigned(turn.conversationId,turn.taskId,turn.sourceMessageId,turn.agentId)
        const sent=await postTaskTurn(rooms,turn,key=>this.#inbox.generated(turn.conversationId,key),assigned)
        if(sent)this.invalidate()
        return sent
      },sent=>sent?{status:'succeeded',note:'已取得群消息回执'}:{status:'skipped',note:'未确认回群，保留任务记录'})),
      post:async (roomId,text,agentId,messageId,replyTo)=>{
        if(messageId&&agentId&&agentId!==rooms.room(roomId).managerId)this.#inbox.generated(roomId,messageId)
        const receipt=await postProjectMessage(rooms,roomId,text,agentId,messageId,replyTo)
        this.invalidate()
        return receipt
      },
      backupPort:{
        put:async(d,bytes)=>(await rooms.backup({conversationId:d.projectId,taskId:d.taskId,version:d.version,
          filename:d.path,deliveryId:d.deliveryId,bytes,retentionDays:this.#settings.retentionDays})).id,
        get:async(_,key)=>Buffer.from((await rooms.downloadBackup(key)).base64,'base64'),
      },
    })
    this.#temporary=new HostTemporary(this.#db,{
      accountId:this.#self,deviceId:this.#install.deviceId,settings:()=>this.#settings,
      copyRetention:(room,task)=>this.#automation.copyRetention(room,task),
      setCopyRetention:(room,task,actor,days)=>this.#automation.setCopyRetention(room,task,actor,days),
      project:id=>this.#automation.view(id),canRun:(actor,scope)=>this.#canRun(actor,scope),
      canShare:(actor,scope)=>this.#live&&rooms.state.conversations.some(r=>r.id===scope&&isProject(r)&&
        r.ownerId===this.#self&&!r.asAgentId&&!r.staleMemberIds?.length&&r.agentIds.includes(actor))&&
        rooms.state.agents.some(a=>a.id===actor&&a.ownerId===this.#self&&!a.manager),
      authorize:(id,kind)=>this.#control.authorize(id,kind),
    })
    this.#control=new HostControl(client,rooms,{
      snapshot:key=>this.#automation.snapshot(key),
      checkpoint:key=>this.#automation.checkpoint(key),
      temporarySnapshot:id=>this.#temporary.snapshot(id),
      temporaryLimits:async(device,groups)=>{
        const result=await backupLimits(rooms,device,groups,this.#settings.retentionDays).catch(()=>undefined)
        if(this.#live&&(!result||result.unavailable))this.#notice='部分摘录的保存期限未能核对，请检查私有备份和原设备。'
        else if(this.#live&&result?.limits.size)this.#notice='已按私有备份缩短临时摘录的保存期限。正式交付仍需回原设备核对。'
        return result?.limits
      },
      temporaryRestore:(id,value,limits)=>this.#temporary.restore(id,value,limits),
      hasTemporary:id=>this.#temporary.hasShared(id),
      temporaryRestrict:(id,value)=>this.#temporary.restrict(id,value),
      temporaryFinish:(id,limits,purpose)=>this.#temporary.finishReassigned(id,limits,purpose),
      restore:(key,snapshot,expectedDigest,acknowledged)=>this.#automation.restore(key,snapshot,expectedDigest,acknowledged),
      suspendForTransfer:async key=>{
        this.#inbox.forget(key)
        await Promise.all([this.#automation.suspendForTransfer(key),this.#duplicates.suspend(key)])
      },
      recover:key=>this.#automation.recover(key),
    })
    this.#inbox=new ProjectInbox(rooms,this.#control,this.#automation,()=>this.#live&&this.#online)
    this.#partners=new Partners(client,rooms,{modelPort:port,generate:args=>this.#brain.answer({...args,isolated:true}),settings:()=>this.#settings,
      receivePartnerResult:data=>this.#automation.receivePartnerResult(data)})
    const localFiles={
      accountId:this.#self,workspace:()=>this.#settings.workspace,
      authorize:(roomId:string)=>this.#control.authorize(roomId,'deliver'),
      canRun:(roomId:string)=>this.#live&&this.#online&&this.#control.status(roomId).canRun&&
        this.#automation.view(roomId)?.status==='active',
    }
    this.#patches=new HostPatches(this.#db,localFiles)
    this.#fileText=new HostFileText({...localFiles,rooms,control:this.#control,live:()=>this.#live&&this.#online,
      closed:id=>this.#automation.view(id)?.status==='closed'})
    this.#workbooks=new HostWorkbookCandidates(this.#db,{...localFiles,deviceId:this.#install.deviceId})
    this.#schedules=new HostSchedules(this.#db,{accountId:this.#self,automation:this.#automation,rooms,
      control:this.#control,live:()=>this.#live&&this.#online})
    this.#invitations=new HostInvitations(rooms,{project:id=>this.#automation.view(id),
      inviteWaitMinutes:()=>customizationOf(this.#settings).inviteWaitMinutes,
      basis:id=>this.#library.basis(id),control:this.#control,live:()=>this.#live&&this.#online})
    await this.#refresh(true)
    if(!this.#live)return
    this.#started=true
    this.#directoryOutbox.wake()
    this.#feedback.wake()
    this.#checkPartners()
    this.#timer=setInterval(()=>this.#backgroundRefresh(),5_000).unref()
  }

  #backgroundRefresh(){
    if(!this.#live||this.#background)return
    this.#background=this.#refresh().catch(()=>{
      if(this.#live)this.#notice='后台同步没有完成，请检查服务与授权'
    }).finally(()=>{this.#background=undefined})
  }

  #canRun(actorId:string,scopeId:string) {
    if(!this.#live)return false
    const agent=this.#rooms.state.agents.find(a=>a.id===actorId)
    if(!agent||agent.ownerId!==this.#self||agent.manager)return false
    if(scopeId===this.#self)return this.#online||this.#client.canAskOffline()
    const room=this.#rooms.state.conversations.find(r=>r.id===scopeId)
    if(!room||!this.#online||room.staleMemberIds?.length||!room.agentIds.includes(actorId))return false
    if(!isProject(room))return true
    if(room.asAgentId===actorId)return this.#rooms.state.collaborations.some(g=>g.agentId===actorId&&
      g.conversationId===room.id&&g.status==='active'&&g.expiresAt>Date.now()&&Object.values(g.approvals).every(Boolean))
    return room.ownerId===this.#self&&this.#control.status(scopeId).canRun
  }

  #hasRelay(){
    return this.#rooms.state.collaborations.some(g=>g.status==='active'&&g.payerId!==g.ownerId&&
      (g.ownerId===this.#self||g.payerId===this.#self))
  }

  invalidate(){
    this.#revision++
    // Coalesce wake-ups between the payer and guest. A background read never
    // schedules itself, and a lost wake-up still has the regular polling path.
    if(!this.#started||!this.#live||!this.#online||this.#background||this.#relayWake||!this.#hasRelay())return
    this.#relayWake=setTimeout(()=>{
      this.#relayWake=undefined
      if(this.#online&&this.#seen!==this.#revision)this.#backgroundRefresh()
    },40).unref()
  }

  async #refresh(force=false){
    if(!this.#live)return
    if(this.#sync){
      await this.#sync
      if(!force||!this.#live)return
    }
    if(!force&&this.#seen===this.#revision&&Date.now()-this.#updatedAt<5000)return
    const pending=this.#readState()
    this.#sync=pending
    try{await pending}finally{if(this.#sync===pending)this.#sync=undefined}
  }

  #fill(id:string){
    const active=this.#backfill.get(id)
    if(active)return active
    const job=new Promise<void>(resolve=>setImmediate(resolve)).then(async()=>{
      if(!this.#live||!this.#online)return
      await this.#client.syncWithoutResult(id)
      if(this.#live){this.#receipts.wake(id);this.invalidate()}
    }).finally(()=>this.#backfill.delete(id))
    this.#backfill.set(id,job)
    return job
  }

  // Another window can turn off history or replay before our next view refresh.
  #savedSettings(){
    return this.#db.get<Settings>('app.settings','current')??this.#settings
  }

  #historyNotice(error:unknown){
    if(!this.#live)return
    this.#notice=historyLocked(error)?'部分会话需先在账号设置里核实身份指纹或恢复历史记录。':'部分历史尚未同步完成，稍后会继续。'
  }

  async #readState(rechecking?:'history'|'directory'):Promise<void>{
    const connection=this.#connectionGeneration
    const generation=this.#revision
    const rooms=this.#rooms,client=this.#client
    let retryRead:'history'|'directory'|undefined='history'
    try{
      const directoryRead=await client.refresh({directoryOnly:!!rechecking})
      if(!this.#live)return
      // A receipt can arrive while reconciliation is finishing. Never use an
      // older list to drop a newly confirmed membership or switch the room.
      if(!client.currentDirectory(directoryRead)){
        this.invalidate()
        return
      }
      if(connection!==this.#connectionGeneration)return
      this.#online=true
      const state=this.#directoryOutbox.ready(rooms.readyDirectory(directoryRead))
      rooms.update(state)
      this.#profiles.pin(state.agents)
      if(rechecking==='directory'){
        // A later room read advanced the local grant. Refresh the visible
        // audience now, leaving workers and the inbox to the next poll.
        this.invalidate()
        return
      }
      this.#rooms.resumeReads(this.#receipts)
      // A matching revision cancels an older pending download. A slow
      // directory link must not block messages or change active assistants.
      void this.#templates.refresh(state.templateRevision).then(updated=>{
        if(updated&&this.#live){this.#profiles.pin(rooms.state.agents);this.invalidate()}
      }).catch(()=>{})
      const current=rooms.activeId
      const ordered=[...state.conversations].sort((a,b)=>Number(b.id===current)-Number(a.id===current)||b.updatedAt-a.updatedAt)
      const changed=ordered.filter(r=>!r.staleMemberIds?.length&&client.cursor(r.id)<r.lastSeq)
      // Resolve the visible thread first. Limit simultaneous history reads and leave space for control.
      const batch=changed.slice(0,12)
      for(let i=0;i<batch.length&&this.#live;i+=3){
        const reads=await Promise.all(batch.slice(i,i+3).map(async r=>{
          try{
            if(r.lastSeq-client.cursor(r.id)>100)await client.syncRecentWithoutResult(r.id)
            else await client.syncWithoutResult(r.id)
          }catch(error){
            // Finish the other reads before rechecking a changed audience.
            if(error instanceof Error&&error.message==='SYNC_STALE_ROOM')return error
            if(!historyLocked(error))throw error
            this.#historyNotice(error)
          }
        }))
        const stale=reads.find(error=>error!==undefined)
        if(stale)throw stale
      }
      retryRead=undefined
      if(!this.#live)return
      this.#receipts.wake()
      if(this.#started)this.#feedback.wake()
      const directory=rooms.state
      const teams=directory.conversations.filter(isProject).sort((a,b)=>Number(!!a.parentId)-Number(!!b.parentId))
      for(const r of teams){
        if(r.ownerId===this.#self)this.#automation.ensure(rooms.view(r),directory.agents,this.#db.get<string>('app.group.goal',r.id))
      }
      await this.#control.refresh()
      retryRead='directory'
      const history=await this.#library.refresh()
      retryRead=undefined
      if(!this.#live)return
      await this.#knowledgeSync.refresh(history)
      await this.#resumeReactions()
      if(this.#live&&this.#online&&connection===this.#connectionGeneration){
        this.#directoryOutbox.wake()
        this.#resumeAutoSends()
      }
      retryRead='directory'
      await this.#inbox.refresh()
      retryRead=undefined
      await reconcileClosed(rooms,()=>this.#live&&this.#online)
      if(!this.#live)return
      for(const r of batch){
        if(this.#backfill.size>=3)break
        if(client.cursor(r.id)<r.lastSeq&&!this.#backfill.has(r.id)){
          void this.#fill(r.id).catch(error=>this.#historyNotice(error))
        }
      }
      this.#seen=generation
      this.#updatedAt=Date.now()
      if(changed.length>batch.length)this.invalidate()
      if(this.#started)this.#checkPartners()
    }catch(e){
      // A guest can leave while fetching history, or between the memory
      // sync and the inbox's page read. Never replay a user command, draft
      // reconciliation or a worker when rechecking the directory once.
      if(retryRead&&!rechecking&&e instanceof Error&&e.message==='SYNC_STALE_ROOM'&&
        this.#live&&connection===this.#connectionGeneration)return this.#readState(retryRead)
      if(!networkError(e))throw e
      if(connection!==this.#connectionGeneration)return
      this.#online=false
      this.#updatedAt=Date.now()
      this.#seen=generation
    }
  }

  #checking?:Promise<void>
  #checkAgain=false
  #checkPartners(){
    if(!this.#live||!this.#online)return
    if(this.#checking){
      if(this.#hasRelay())this.#checkAgain=true
      return
    }
    const failed=()=>{if(this.#live)this.#notice='部分协作请求或周期工作尚未处理，请核对授权、模型和材料范围'}
    this.#checking=(async()=>{
      await this.#partners.refresh().catch(failed)
      for(const room of this.#rooms.state.conversations){
        if(!this.#live||!this.#online)break
        if(!isProject(room)||room.ownerId!==this.#self)continue
        try{
          if(await this.#schedules.tick(room.id))this.invalidate()
          if(this.#live&&this.#online)await this.#automation.review(room.id)
          if(room.kind==='task'&&this.#live&&this.#online&&await this.#invitations.tick(room.id))this.invalidate()
        }catch{failed()}
      }
    })().catch(failed).finally(()=>{
      this.#checking=undefined
      if(this.#checkAgain){
        this.#checkAgain=false
        this.#checkPartners()
      }
    })
  }

  readonly #delivery=new ChatSends()
  // Keep manager turns ordered, but never let a task or a model hold the
  // transport queue after the server has acknowledged the user's message.
  readonly #reactions=new ChatSends()
  readonly #sending=new Set<string>()
  readonly #intents='app.send.intent'
  #intent(key:string){
    return this.#db.get<SendIntent>(this.#intents,key)
  }

  // Chat history, automatic replies and a person's drafts share the transport.
  // A user speaking as their own AI also has an explicit send intent.
  #userDraft(m:PlainMessage){
    return m.mode==='forward'||(m.mode==='message'&&this.#intent(m.clientId)?.conversationId===m.conversationId)
  }

  #audienceChanged(m:PlainMessage){
    if(m.status!=='queued'||m.mode==='forward')return false
    const intent=this.#intent(m.clientId)
    const room=this.#rooms.state.conversations.find(r=>r.id===m.conversationId)
    return !intent||!room||intent.conversationId!==room.id||intent.membershipId!==room.membershipId||
      intent.revision!==room.revision||!!room.staleMemberIds?.length
  }

  #checkProjectAssignment(conversationId:string,release:boolean){
    const room=this.#rooms.room(conversationId)
    if(room.asAgentId)throw new UserError('不能转派本次协作，请由原派工方核对授权')
    if(room.ownerId!==this.#self||this.#automation.view(room.id)?.status!=='active'||
        (release&&!this.#control.status(room.id).canRun)){
      throw new UserError('项目已暂停或结束，或当前成员无派工权限，请重新确认派工。')
    }
  }

  #checkDraft(m:PlainMessage,release:boolean){
    if(!this.#userDraft(m))throw new UserError('待发箱只能发送或删除用户草稿。')
    if(m.status!=='queued')return
    if(this.#audienceChanged(m))throw new UserError('成员范围已改变，请重新确认消息。')
    if(release&&this.#directoryOutbox.removing(m.conversationId))
      throw new UserError('成员移出尚未生效，请先在待同步列表核对接收人。')
    const questionTaskId=this.#intent(m.clientId)?.questionTaskId
    if(questionTaskId){
      const pending=m.replyTo?this.#automation.pendingQuestion(m.conversationId,m.replyTo):undefined
      if(!pending||pending.taskId!==questionTaskId||release&&!this.#canRun(pending.expectedAssigneeId,m.conversationId)){
        throw new UserError('原提问已变化或暂时无法处理，请先核对任务详情。')
      }
    }
    if(this.#rooms.projectMessage(m).assigneeId){
      this.#checkProjectAssignment(m.conversationId,release)
      this.#rooms.checkAssignment(m)
    }
  }

  #editDraft(input:Input){
    const key=id(input.id)
    return this.#db.transaction(()=>{
      const message=this.#client.localPost(key)
      if(this.#delivery.has(key)||this.#sending.has(key)||message?.status==='unknown')throw new UserError('消息正在发送或核对回执，暂不能编辑')
      if(!message||message.status!=='queued')throw new UserError('这条待发消息已修改、删除或发出，请重新核对')
      const intent=this.#intent(key)
      if(!intent||message.mode!=='message'||intent.conversationId!==message.conversationId||message.senderId!==this.#self){
        throw new UserError('只能编辑本人未发出的消息，转发摘要需重新确认披露')
      }
      // A queued assignment needs renewed consent. Match the sheet's local
      // control check even if this edit arrived after a handoff.
      this.#checkDraft(message,true)
      const next=this.#rooms.editQueued(message,input)
      this.#db.set(this.#intents,next,intent)
      this.#db.delete(this.#intents,key)
      return {id:next}
    })
  }

  async #resumeReactions(){
    for(const [key,intent] of this.#db.entries<SendIntent>(this.#intents)){
      if(!this.#live)return
      // refresh() already reconciled uncertain receipts. A queued or unknown
      // message has no reaction to resume, and a second lookup can race it.
      if(intent.autoSync){
        const message=this.#client.localPost(key)
        if(message&&message.status!=='sent')continue
      }
      if(this.#delivery.has(key)||this.#reactions.has(key))continue
      try{await this.#sendAndReact(key)}
      catch(error){
        if(networkError(error))throw error
        if(historyLocked(error))this.#historyNotice(error)
        else this.#notice='已发送消息的答复或派工尚待核对。'
      }
    }
  }

  async #sendAndReact(key:string,send?:()=>Promise<PlainMessage>){
    if(this.#sending.has(key))return
    this.#sending.add(key)
    try{
      const intent=this.#intent(key)
      let sent:PlainMessage
      if(send)sent=await send()
      else{
        if(!intent)return
        try{sent=await this.#client.reconcile(key)}
        catch(error){
          if(!(error instanceof Error&&error.message==='SYNC_NOT_QUEUED'))throw error
          this.#db.delete(this.#intents,key)
          return
        }
      }
      if(!this.#live||sent.status!=='sent')return
      if(intent){
        if(!this.#intent(key))return
        const room=this.#rooms.state.conversations.find(r=>r.id===intent.conversationId)
        if(!room||room.membershipId!==intent.membershipId||room.revision!==intent.revision||
          sent.clientId!==key||sent.conversationId!==room.id||sent.revision!==intent.revision){
          this.#db.delete(this.#intents,key)
          if(send)throw new UserError('会话成员或权限已变化，原消息只作记录，请重新确认派工范围。')
          return
        }
        if(room.staleMemberIds?.length||this.#jobs.has(sent.id))return
      }
      await this.#react(sent,intent?.questionTaskId)
      if(!this.#live||!intent)return
      const job=this.#jobs.get(sent.id)
      if(job)void job.job.then(()=>{if(this.#live)this.#db.delete(this.#intents,key)})
      else this.#db.delete(this.#intents,key)
    }finally{this.#sending.delete(key)}
  }

  #recordAccess(){
    // Only the seat that could see an event may see it again. Matching a
    // display name or joining a second time does not recover that seat.
    const seats=new Map(this.#rooms.state.conversations.filter(room=>this.#online&&
      !room.staleMemberIds?.length&&room.memberIds.includes(this.#self)).map(room=>[room.id,room]))
    return (row:AppState['records'][number])=>{
      if(row.scopeId){
        const room=seats.get(row.scopeId)
        return !!room&&!!row.membershipId&&row.membershipId===room.membershipId
      }
      // Legacy handlers logged either the raw scope or the display name.
      // Never guess an authorization from a free-text label or a task id.
      if(row.project===this.#self)return true
      if(row.project){
        const room=seats.get(row.project)
        return !!room&&!room.asAgentId&&room.ownerId===this.#self
      }
      return !row.task
    }
  }

  #flowKey(conversationId:string,taskId:string,source=false):FlowKey|undefined{
    const room=this.#rooms.state.conversations.find(r=>r.id===conversationId)
    if(!room||!isProject(room)||!room.membershipId||room.asAgentId||room.ownerId!==this.#self||
        !room.memberIds.includes(this.#self)||room.staleMemberIds?.length)return
    if(room.kind==='task'&&!this.#rooms.state.conversations.some(r=>r.id===room.parentId&&r.kind==='project'&&
        r.ownerId===this.#self&&!r.asAgentId&&!r.staleMemberIds?.length&&r.memberIds.includes(this.#self)))return
    return {conversationId,taskId,membershipId:room.membershipId,...(source&&{source:true})}
  }

  #flowView(action:string,input:Input){
    const session=this.#client.session
    const denied=()=>new UserError('当前身份无法查看这项任务的本机执行记录')
    if(!session.trusted||session.locked||
        session.accountId!==this.#self||session.deviceId!==this.#install.deviceId)throw denied()
    if(action==='task.flow.index'){
      const entries:TaskFlowIndexEntry[]=[]
      for(const room of this.#rooms.state.conversations){
        if(!isProject(room))continue
        const base=this.#flowKey(room.id,'')
        if(!base)continue
        for(const {id:taskId,sourceMessageId} of this.#automation.taskFlowKeys(room.id)){
          const source=sourceMessageId?{...base,taskId:sourceMessageId,source:true as const}:undefined
          entries.push(...this.#flows.index({...base,taskId},source))
        }
      }
      return entries.sort((a,b)=>b.lastAt-a.lastAt)
    }
    const group=id(input.conversationId),taskId=string(input.taskId,192)
    const key=this.#flowKey(group,taskId)
    if(!key||this.#rooms.activeId!==group)throw denied()
    const task=this.#automation.taskFlowKeys(group).find(t=>t.id===taskId)
    if(!task)throw denied()
    const source=task.sourceMessageId?this.#flowKey(group,task.sourceMessageId,true):undefined
    if(action==='task.flow')return this.#flows.view(key,source)
    const result=action==='task.flow.context'?this.#flows.context(key,id(input.id),source):
      this.#flows.detail(key,id(input.id),(role,receipt)=>
        this.#roles.command('system.detail',{role,id:receipt}) as SystemRoleDetail,source)
    if(!result)throw denied()
    return result
  }

  /** Navigation and cached pages never wait for a cloud request. Only an
   * explicit page outside the cache can join a background history transfer. */
  localView(action:string,input:Input):unknown{
    if(!this.#live||!this.#started)throw new UserError('本机会话尚未准备好')
    if(['task.flow','task.flow.detail','task.flow.context','task.flow.index'].includes(action))return this.#flowView(action,input)
    if(action==='agent.capabilities')return this.#capabilityGroups(
      input.agentId===undefined?undefined:this.#editableActor(id(input.agentId)))
    if(action==='system.feedback.status'||action==='system.feedback.set')return this.#feedback.command(action,input)
    if(['system.list','system.history','system.detail','system.version'].includes(action))
      return this.#roles.command(action,input)
    const rooms=this.#rooms
    const room=rooms.room(input.conversationId)
    if(!room.memberIds.includes(this.#self)||input.viewKey!==rooms.viewKey(room))
      throw new UserError('会话成员资格已变化，请重新打开')
    if(action==='history.page'){
      // Older rows and saved reading positions are in the same encrypted
      // account store as the recent window. Never queue a hit behind a poll.
      const page=()=>{
        if(!this.#live)throw new UserError('会话已结束')
        const current=rooms.room(room.id)
        if(current.membershipId!==room.membershipId||current.revision!==room.revision||
           current.staleMemberIds?.includes(this.#self)||input.revision!==current.revision)
          throw new UserError('会话成员资格已变化，请重新打开')
        if(Math.min(current.lastSeq,integer(input.beforeSeq,1)-1)>this.#client.visibleSeq(current))
          throw new UserError('本机还没有这段记录，请稍后重试')
        return rooms.page(input)
      }
      try{return page()}
      catch(error){
        if(!(error instanceof Error)||error.message!=='SYNC_HISTORY_GAP')throw error
        if(!this.#online)throw new UserError('本机还没有这段记录，请联网后再试')
        // Only a real gap needs the network. Share the ongoing transfer and
        // check the same room admission again before projecting its result.
        return this.#fill(room.id).then(page)
      }
    }
    if(action==='draft')return rooms.saveDraft(input)
    if(action==='open'){
      rooms.focusLocal(room.id)
      // The normal directory refresh already prioritises the selected room.
      // Do not refetch a complete history or queue a refresh on each click.
      if(this.#online&&this.#client.cursor(room.id)<room.lastSeq&&!this.#sync&&!this.#backfill.has(room.id)){
        this.invalidate()
        this.#backgroundRefresh()
      }
      return
    }
    if(action==='read'){
      const seq=integer(input.seq)
      if(seq<=room.readSeq||room.staleMemberIds?.includes(this.#self))return
      if(!this.#online){const read=rooms.read(room,seq);this.invalidate();return read}
      if(seq>this.#client.visibleSeq(room))throw new UserError('已读位置超出当前记录，请稍后重试')
      this.#receipts.push(room.id,room.membershipId,seq)
      if(seq>this.#client.cursor(room.id)&&!this.#sync&&!this.#backfill.has(room.id))
        void this.#fill(room.id).catch(error=>this.#historyNotice(error))
      return
    }
    throw new UserError('不支持的本机操作')
  }

  #compose(input:Input,background=false){
    const rooms=this.#rooms,client=this.#client
    const r=rooms.room(input.conversationId)
    const clientId=id(input.requestId)
    if(client.wasEdited(clientId))throw new Error('SYNC_DRAFT_REPLACED')
    if(!background&&(this.#sending.has(clientId)||this.#delivery.has(clientId)||this.#reactions.has(clientId)))throw new UserError('消息正在发送，请核对原消息回执。')
    const intent=this.#intent(clientId)
    if(intent&&(intent.conversationId!==r.id||intent.revision!==r.revision||intent.membershipId!==r.membershipId)){
      throw new UserError('授权范围已改变，请重新确认消息。')
    }
    if(input.queueOnly!==undefined&&typeof input.queueOnly!=='boolean')throw new UserError('请确认消息是发送还是仅存入待发箱')
    // The user may have pressed “存入待发箱” while the network was recovering.
    const queueOnly=input.queueOnly===true
    const previous=client.localPost(clientId)
    const release=this.#online&&!queueOnly
    if(previous?.status==='sent'&&!intent&&input.questionTaskId!==undefined){
      if(previous.conversationId===r.id&&previous.replyTo===input.replyTo&&previous.text===input.text)return
      throw new UserError('该回复已经发送，请核对原消息。')
    }
    const pending=isProject(r)&&r.ownerId===this.#self&&typeof input.replyTo==='string'
      ?this.#automation.pendingQuestion(r.id,input.replyTo):undefined
    if((input.questionTaskId!==undefined||pending)&&previous?.status!=='sent'){
      if(!pending||input.questionTaskId!==undefined&&pending.taskId!==input.questionTaskId||
        !release||r.id!==rooms.activeId||!this.#canRun(pending.expectedAssigneeId,r.id)){
        throw new UserError('问题、执行者或调度状态已变化，请打开任务详情核对后再回复。')
      }
      if(input.agentId||input.attachment||typeof input.text!=='string'||!input.text.trim()||input.text.length>8000){
        throw new UserError('请直接回复问题，限 8000 字以内的文字，请勿同时指派或附加文件。')
      }
    }
    if(!background&&previous?.status==='queued')this.#checkDraft(previous,release)
    else if(!previous&&input.agentId&&isProject(r))this.#checkProjectAssignment(r.id,release)
    return {r,clientId,intent,queueOnly,previous,release,pending}
  }

  /** Local acceptance and cloud delivery are separate. Automatic delivery
   * requires consent on the original message, never inferred on upgrade. */
  submit(input:Input) {
    if(!this.#live||!this.#started||input.localOnly===true)throw new UserError('请等待当前账号就绪')
    const rooms=this.#rooms
    const room=rooms.room(input.conversationId)
    if(input.viewKey!==rooms.viewKey(room)||input.revision!==room.revision||
        !room.memberIds.includes(this.#self)||room.staleMemberIds?.includes(this.#self)){
      throw new UserError('会话成员或权限已变化，请重新打开后确认')
    }
    if(this.#directoryOutbox.removing(room.id))
      throw new UserError('成员移出尚未生效，请先在待同步列表核对接收人。')
    const prepared=this.#compose(input,true)
    if(!prepared)return
    const {clientId,intent,pending,release,previous}=prepared
    const privateOnly=input.privateOnly===true
    if(privateOnly){
      if(input.queueOnly||input.agentId||input.attachment||room.kind!=='ai'||room.ownerId!==this.#self||
          room.asAgentId||room.memberIds.length!==1||room.agentIds.length!==1||!this.#client.canAskOffline()){
        throw new UserError('当前无法使用离线个人对话，请核对账号和会话。')
      }
      const text=string(input.text,32000)
      const prior=previous??this.#client.personalMessages(room.id).find(m=>m.clientId===clientId)
      if(prior?.mode==='history'){
        if(prior.conversationId===room.id&&!prior.agentId&&prior.text===text)return
        throw new UserError('请核对之前的离线提问。')
      }
    }
    const autoSync=input.syncOnConnect===true&&!privateOnly&&!prepared.queueOnly&&!pending&&
      !input.relayDisclosure&&!room.asAgentId&&!/^请?读取本地文件「/u.test(String(input.text))&&
      (!input.agentId||rooms.state.agents.some(a=>a.id===input.agentId&&a.ownerId===this.#self))
    const {created}=this.#db.transaction(()=>{
      const staged=rooms.enqueue(input)
      if(staged.created){
        if(intent)throw new UserError('请先核对原消息的发送结果')
        // Keep the position even if an edit replaces the client id or two
        // sends share the same millisecond (including across local windows).
        const order=(this.#db.get<number>('app.send','order')??0)+1
        this.#db.set('app.send','order',order)
        this.#db.set(this.#intents,clientId,{conversationId:room.id,revision:room.revision,membershipId:room.membershipId,
          order,background:true,...(autoSync&&{autoSync:true}),...(pending&&{questionTaskId:pending.taskId})})
      }
      return staged
    })
    if(!created||!release&&!privateOnly)return
    this.#deliver(room.id,clientId,privateOnly)
  }

  #pauseAutoSend(key:string,reason:string){
    const intent=this.#intent(key)
    if(!intent?.autoSync)return
    const {autoSync:_,...rest}=intent
    this.#db.set(this.#intents,key,{...rest,syncIssue:reason})
  }

  // Only after a fresh directory and current grants have been applied. One
  // conversation's attachments never hold up another conversation's text.
  #resumeAutoSends(){
    const queue=this.#db.entries<SendIntent>(this.#intents).filter(([,row])=>row.autoSync)
      .sort((a,b)=>a[1].order!-b[1].order!)
    const blocked=new Set<string>()
    for(const [key,intent] of queue){
      if(blocked.has(intent.conversationId)||this.#directoryOutbox.removing(intent.conversationId))continue
      const m=this.#client.localPost(key)
      if(!m||m.status==='sent')continue
      if(m.status!=='queued'){blocked.add(intent.conversationId);continue}
      if(this.#audienceChanged(m)){
        this.#pauseAutoSend(key,'成员范围已改变，请重新确认消息。')
        continue
      }
      this.#deliver(intent.conversationId,key,false)
    }
  }

  #earlierDelivery(intent:SendIntent){
    return this.#db.entries<SendIntent>(this.#intents).some(([key,row])=>{
      if(!row.autoSync||row.conversationId!==intent.conversationId||row.order!>=intent.order!)return false
      const post=this.#client.localPost(key)
      return post&&post.status!=='sent'
    })
  }

  #deliver(roomId:string,clientId:string,privateOnly:boolean){
    const rooms=this.#rooms
    this.#delivery.submit(roomId,clientId,async signal=>{
      if(!this.#live||!this.#online&&!privateOnly)return
      const draft=this.#client.localPost(clientId)
      if(!draft||draft.status!=='queued')return
      const intent=this.#intent(clientId)
      if(!intent||intent.conversationId!==roomId||this.#sending.has(clientId))return
      if(intent.autoSync&&this.#earlierDelivery(intent))return
      this.#checkDraft(draft,true)
      const room=rooms.room(roomId)
      const assignee=rooms.projectMessage(draft).assigneeId
      if(intent.autoSync){
        const session=this.#client.session
        if(!session.trusted||session.locked||session.accountId!==this.#self||draft.senderId!==this.#self||
          !room.memberIds.includes(this.#self)||room.asAgentId||intent.questionTaskId||
          /^请?读取本地文件「/u.test(draft.text)||
          assignee&&!rooms.state.agents.some(a=>a.id===assignee&&a.ownerId===this.#self))
          throw new UserError('发言身份或授权需重新确认。')
      }
      if(privateOnly){
        await this.#privateAnswer(draft,room.agentIds[0],signal)
        return
      }
      if((assignee||intent.questionTaskId)&&isProject(room)){
        if(!await this.#control.authorize(room.id,'dispatch'))throw new UserError('派工资格已变化，请在待发箱核对原消息。')
        if(!this.#live||!this.#online)return
        this.#checkDraft(draft,true)
      }
      const post=await rooms.sendQueued(clientId,signal)
      if(!this.#live)return
      if(post.status==='sent'){
        this.#reactions.submit(room.id,clientId,async()=>{
          await this.#sendAndReact(clientId,async()=>post)
          this.invalidate()
        },()=>{
          if(!this.#live)return
          this.#notice='消息已发送，答复或派工尚待核对。'
          this.invalidate()
        })
      }else if(post.status==='unknown')this.#notice='正在核对发送结果，请勿重复发送'
      else if(!intent.autoSync)this.#notice='未能发送，消息已保留在待发箱'
      this.invalidate()
    },error=>{
      if(!this.#live)return
      if(this.#client.localPost(clientId)?.status==='sent')this.#notice='消息已发送，答复或派工尚待核对。'
      else if(privateOnly)this.#notice='离线回答未完成，问题已保留在待发箱。'
      else if(this.#intent(clientId)?.autoSync){
        if(networkError(error))this.#online=false
        else this.#pauseAutoSend(clientId,error instanceof UserError?error.message:
          historyLocked(error)?'请核实身份后再发送。':'请核对原消息、附件及成员范围。')
      }
      else if(error instanceof UserError)this.#notice=error.message
      else if(historyLocked(error))this.#historyNotice(error)
      else this.#notice='发送未完成，请到待发箱核对消息及成员范围。'
      this.invalidate()
    })
  }

  // A private offline turn never becomes a live chat send on reconnect. Only
  // a completed question and answer may enter the existing history sync.
  async #privateAnswer(draft:PlainMessage,agentId:string,signal:AbortSignal){
    const {conversationId,clientId,text}=draft
    const client=this.#client
    if(!client.canAskOffline())throw new UserError('离线对话授权已过期')
    const answer=await this.#brain.answer({actorId:agentId,scopeId:this.#self,requestId:clientId,prompt:text,privateOnly:true})
    signal.throwIfAborted()
    this.#db.transaction(()=>{
      this.#checkDraft(draft,false)
      if(!client.discard(clientId))throw new UserError('离线提问已变更')
      client.recordPrivateAnswer(clientId,text,answer,{conversationId,agentId})
      this.#db.delete(this.#intents,clientId)
    })
    this.invalidate()
  }

  waitForSends(ids:string[],signal?:AbortSignal) {
    return this.#delivery.wait(ids,signal)
  }

  /** Serialize mutations for one room, independently of the poll, the send
   * queue, unrelated rooms and any running model. The renderer selects focus. */
  changeDirectory(action:string,input:Input){
    if(input.syncOnConnect===true){
      const {syncOnConnect:_,...payload}=input
      return this.#directoryOutbox.submit(action,payload)
    }
    return this.#changeDirectory(action,input)
  }

  #changeDirectory(action:string,input:Input){
    const creating=action==='agent.create'||action==='agent.copy'
    const key=creating||action==='create'?'new:'+id(input.requestId):'room:'+id(input.conversationId)
    const current=()=>this.#live&&this.#started&&this.#client.session.accountId===this.#self
    const run=async()=>{
      if(!current())throw new UserError('会话已结束')
      if(!this.#online)throw new UserError('协作服务暂时离线，请在重连后重试')
      const rooms=this.#rooms
      try{
        const room=await rooms.changeDirectory(action,input,current,
          action==='agent.create'?this.#profiles.creation(input):undefined)
        if(!current())throw new UserError('账号已切换')
        if(creating){
          this.#profiles.pin(rooms.state.agents)
          logEvent(this.#db,action==='agent.copy'?'复制智能体':'创建智能体','已处理')
          return {conversationId:room.id}
        }
        if((action==='group.member'||action==='create')&&isProject(room)){
          this.#automation.ensure(rooms.view(room),rooms.state.agents,this.#db.get<string>('app.group.goal',room.id))
          if(action==='create'){
            // Only the new project's control state is needed to enable dispatch.
            // A network failure here must never lead to a second chat.create.
            try{await this.#control.refresh(room.parentId??room.id)}
            catch{if(current())this.#notice='群已创建，正在等待核对项目调度资格。'}
            if(!current())throw new UserError('账号已切换')
          }
        }
        if(action==='create')logEvent(this.#db,commandLabel.create,'已处理')
        return {conversationId:room.id,revision:room.revision}
      }catch(error){
        if(current()&&networkError(error))this.#online=false
        throw error
      }finally{
        // A failed acknowledgment may also have changed the remote list.
        // Let the normal poll reconcile it, without replaying the mutation.
        if(current())this.invalidate()
      }
    }
    const previous=this.#directoryWrites.get(key)
    const work=(previous?previous.then(run,run):run()).finally(()=>{
      if(this.#directoryWrites.get(key)===work)this.#directoryWrites.delete(key)
    })
    this.#directoryWrites.set(key,work)
    return work
  }

  async localAction(action:string,input:Input){
    if(!this.#live||!this.#started||!localEdits.has(action)&&!localLookups.has(action))
      throw new UserError('本机操作尚未就绪')
    if(action.startsWith('skill.'))return this.#learning.command(action,input)
    if(action.startsWith('mcp.')||action==='knowledge.search')return this.#brain.manage(action,input)
    return this.action(action,input)
  }

  async action(action:string,input:Input):Promise<unknown>{
    if(!this.#live)throw new UserError('会话已结束')
    if(action.startsWith('system.'))return this.#roles.command(action,input)
    if(action.startsWith('featured.'))return this.#featured.run(action,input)
    const client=this.#client,rooms=this.#rooms
    if(action==='friend.search'){
      if(!this.#online)throw new UserError('协作服务暂时离线，当前操作等待重连')
      return rooms.searchFriend(input)
    }
    // A private file restore checks the live file service directly. It must not
    // run the command refresh that can resume pending work or acquire a lease.
    if(action==='backup.list'||action==='backup.download'||action==='restore.preview'||action==='restore.apply'){
      if(!this.#live||!this.#online)throw new UserError('协作服务暂时离线，当前操作等待重连')
      if(action==='backup.list')return rooms.backups()
      if(action==='backup.download')return rooms.downloadBackup(id(input.id))
      return backupRestore(rooms,this.#settings.workspace,()=>this.#live&&this.#online,action,input)
    }
    if(action==='draft'){rooms.saveDraft(input);return}
    if(action==='agent.capabilities.save'){
      this.#profiles.editManager(this.#editableActor(id(input.agentId)),input)
      this.#brain.market.capabilitiesChanged()
      logEvent(this.#db,'编辑群管理员能力','完成')
      this.invalidate()
      return
    }
    if(action==='agent.configure'||action==='agent.updateTemplate'){
      if(action==='agent.updateTemplate')this.#profiles.updateTemplate(rooms.state.agents,input)
      else {
        this.#profiles.edit(rooms.state.agents,input)
        this.#brain.market.capabilitiesChanged()
      }
      logEvent(this.#db,action==='agent.configure'?'编辑智能体':'更新智能体模板','完成')
      this.invalidate()
      return
    }
    if(action==='agent.avatar'){
      setLocalPortrait(this.#db,this.#install.master,this.#self,rooms.state.agents,input)
      this.invalidate()
      return
    }
    if(action==='prompt.history'||action==='prompt.save'){
      if(!client.session.trusted||client.session.locked||(!this.#online&&!client.canAskOffline()))
        throw new UserError('请在已登录的可信设备上操作')
      const result=await this.#brain.manage(action,input)
      if(action==='prompt.save')logEvent(this.#db,commandLabel[action],'已处理')
      return result
    }
    if(action==='directory.cancel')return this.#directoryOutbox.cancel(input)
    if(action==='outbox.edit')return this.#editDraft(input)
    if(action==='outbox.delete'){
      const key=id(input.id)
      if(this.#delivery.has(key)||this.#sending.has(key))throw new UserError('消息正在发送，请先核对回执')
      if(client.wasEdited(key))throw new Error('SYNC_DRAFT_REPLACED')
      const message=client.localPost(key)
      if(message&&message.status!=='sent'&&!this.#userDraft(message))throw new UserError('只能删除用户草稿。')
      this.#db.transaction(()=>{if(rooms.discard(key))this.#db.delete(this.#intents,key)})
      return
    }
    if(action==='records.export'||action==='records.list'){
      await this.#refresh(true)
      const allow=this.#recordAccess()
      return action==='records.export'?exportCSV(this.#db,input,allow):pageLog(this.#db,input,allow)
    }
    if(action.startsWith('outbound.'))return this.#outbound.command(action,input)
    if(action==='invitation.hold'||action==='invitation.reject'){
      const updated=await this.#invitations.command(action,input)
      this.invalidate()
      return updated
    }
    if(action==='model.test')return this.#modelTests.start(this.#db,this.#install,this.#self,input)
    if(action==='model.configure'){
      if(this.#settings.model.routes)throw new UserError('请在模型页面编辑连接，在岗位页面选择模型')
      this.#settings=await configureModel(this.#db,this.#install,this.#self,input,()=>this.#live)
      this.#modelTests.clear()
      this.#featured.modelChanged()
      return
    }
    if(action==='model.save'||action==='model.delete'||action==='model.assign'){
      const before=this.#settings
      this.#settings=await editModels(this.#db,this.#install,this.#self,action,input,()=>this.#live)
      if(!isDeepStrictEqual(before.model,this.#settings.model))this.#featured.modelChanged()
      return
    }
    if(action==='settings.customize'){
      const overrides=validateCustomization(input.customization)
      const expected=validateCustomization(input.expected)
      this.#db.transaction(()=>{
        const current=settings(this.#db,this.#install,this.#self)
        if(!isDeepStrictEqual(customizationOf({customization:expected}),customizationOf(current)))
          throw new UserError('个性化设置已变更，请先还原并核对新值')
        const next={...current,customization:overrides}
        saveSettings(this.#db,next)
        logEvent(this.#db,'修改个性化设置','完成')
        this.#settings={...this.#settings,customization:overrides}
      })
      this.#featured.sourcesChanged()
      return
    }
    if(action==='settings.save'){
      const active=this.#settings.model
      if(!isDeepStrictEqual(active,settings(this.#db,this.#install,this.#self).model)||
        (active.routes&&!isDeepStrictEqual(record(input.settings).model,active))){
        throw new UserError('请在模型和岗位页面核对最新设置后保存')
      }
      const next=validateSettings(input.settings,this.#settings.recommendationOffset,active.routes?active:undefined)
      const saved=settings(this.#db,this.#install,this.#self)
      if(next.customization===undefined&&saved.customization)next.customization=saved.customization
      if(!isDeepStrictEqual(customizationOf(saved),customizationOf(this.#settings))&&
        !isDeepStrictEqual(customizationOf(next),customizationOf(saved)))throw new UserError('个性化设置已更新，请重新打开设置后保存')
      if(['workspace','notifications','retryCount','retentionDays','skillDepth','recommendationOffset'].some(k=>
        saved[k as keyof Settings]!==this.#settings[k as keyof Settings]&&next[k as keyof Settings]!==saved[k as keyof Settings]))
        throw new UserError('通用设置已在其他窗口修改，请刷新后重试')
      const provider=next.model.provider
      if((provider==='api'||provider==='codex')&&
        (provider!==this.#settings.model.provider||next.model.endpoint!==this.#settings.model.endpoint||
        !hasModelBinding(this.#db,this.#install,this.#self,next.model))) {
        throw new UserError('请先在模型服务中保存并确认连接')
      }
      if(this.#install.requireModelSetup&&!hasModelBinding(this.#db,this.#install,this.#self,next.model)){
        throw new UserError('请至少配置一个能用于日常对话的模型')
      }
      if(next.workspace!==this.#settings.workspace){
        this.#automation.setWorkspace(next.workspace)
        cancelBackupRestore(rooms)
      }
      this.#db.transaction(()=>{
        if(provider!==this.#settings.model.provider)saveModelBinding(this.#db,this.#install,this.#self,next.model)
        saveSettings(this.#db,next)
      })
      if(JSON.stringify(this.#settings.model)!==JSON.stringify(next.model))this.#featured.modelChanged()
      this.#settings=next
      this.#featured.sourcesChanged()
      logEvent(this.#db,commandLabel[action],'完成')
      return
    }
    const memoryEdit=['memory.history','memory.save','memory.confirm','memory.delete','memory.discard'].includes(action)
    if(this.#online||!memoryEdit)await this.#refresh(true)
    if(!this.#live)throw new UserError('会话已结束')
    if(!this.#online){
      if(memoryEdit){
        const result=await this.#library.command(action,input,true)
        if(commandLabel[action])logEvent(this.#db,commandLabel[action],'待同步')
        return result
      }
      if(action==='knowledge.search'||action.startsWith('skill.')&&(localEdits.has(action)||localLookups.has(action)))
        return this.localAction(action,input)
    }
    let result:unknown
    if(action==='open'){
      const r=rooms.room(input.conversationId)
      if(this.#online)await rooms.focus(r.id)
      else rooms.activeId=r.id
      return
    }
    if(action==='read'){
      const r=rooms.room(input.conversationId)
      if(this.#online){
        const seq=integer(input.seq)
        if(seq>client.cursor(r.id)&&seq<=r.lastSeq)await this.#fill(r.id)
        await client.markRead(r.id,seq)
      }else rooms.read(r,integer(input.seq))
      this.invalidate()
      return
    }
    if(action==='send'){
      const prepared=this.#compose(input)
      if(!prepared)return
      const {r,clientId,intent,queueOnly,previous,release,pending}=prepared
      if(!queueOnly&&!intent&&!this.#online&&r.kind==='ai'&&r.memberIds.length===1&&client.canAskOffline()&&!input.attachment){
        const key=id(input.requestId),question=string(input.text,32000)
        const answer=await this.#brain.answer({actorId:r.agentIds[0],scopeId:this.#self,requestId:key,prompt:question,privateOnly:true})
        client.recordPrivateAnswer(key,question,answer,{conversationId:r.id,agentId:r.agentIds[0]})
        rooms.saveDraft({conversationId:r.id,text:''})
      } else{
        if(!intent)this.#db.set(this.#intents,clientId,{conversationId:r.id,revision:r.revision,membershipId:r.membershipId,
          ...(pending&&{questionTaskId:pending.taskId})})
        // Replaying a draft submission cannot select an existing unsent attachment.
        await this.#sendAndReact(clientId,()=>rooms.send(input,!release||previous?.status==='queued'))
      }
      this.invalidate()
      return
    }
    if(action==='outbox.send'){
      const key=id(input.id)
      if(this.#delivery.has(key))throw new UserError('消息正在发送，请先核对回执')
      if(client.wasEdited(key))throw new Error('SYNC_DRAFT_REPLACED')
      const m=client.localPost(key)
      if(m&&m.status!=='sent')this.#checkDraft(m,true)
    }
    if(!this.#online)throw new UserError('协作服务暂时离线，当前操作等待重连')
    if(action==='history.page'){
      const room=rooms.room(input.conversationId)
      if(client.cursor(room.id)<Math.min(room.lastSeq,integer(input.beforeSeq,1)-1))await this.#fill(room.id)
      return rooms.page(input)
    }
    if(action.startsWith('fileText.')){
      result=await this.#fileText.command(action,input)
    }else if(action==='projectReceipt.list'||action==='projectReceipt.confirm'){
      result=await projectReceipt(rooms,action,input,()=>this.#live&&this.#online)
      if(action==='projectReceipt.list')return result
    }else if(action.startsWith('temporary.'))result=await this.#temporary.command(action,input)
    else if(action==='invitation.recommend')result=await this.#invitations.command(action,input)
    else if(action==='components.replace'){
      const room=rooms.room(input.conversationId)
      if(!isProject(room)||room.asAgentId||room.ownerId!==this.#self||
        this.#automation.view(room.id)?.status!=='active')throw new UserError('只有群主可在活动项目中切换组件')
      if(input.confirmed!==true)throw new UserError('请先确认本机、本群要启用的记忆和调度组件')
      result=await this.#library.replaceComponents(room.id,input.implementation,input.generation,{
        scheduler:this.#automation,authorize:()=>this.#control.authorize(room.id,'dispatch'),
        current:()=>this.#live&&this.#online&&this.#control.status(room.id).canRun,
      })
    }
    else if(action.startsWith('patch.')||action.startsWith('schedule.')||action.startsWith('workbook.')){
      const room=rooms.room(input.conversationId)
      if(!isProject(room)||room.ownerId!==this.#self||room.asAgentId)throw new UserError('仅群主可处理本项目的文件和周期任务')
      if(action.startsWith('patch.'))result=await this.#patches.command(action,input)
      else if(action.startsWith('workbook.')){
        if(room.staleMemberIds?.length)throw new UserError('请先核对成员身份，再查看工作簿')
        result=await this.#workbooks.command(action,input)
      }
      else result=await this.#schedules.command(action,input)
    }else if(action==='outbox.send'){
      const key=id(input.id)
      await this.#sendAndReact(key,()=>rooms.sendQueued(key))
    }else if(action==='forward'){
      await forward(rooms,input)
    }else if(action==='restore.inventory')return recoveryInventory(rooms,{project:key=>this.#automation.view(key),
      temporary:this.#temporary,canRun:key=>this.#control.status(key).canRun},input)
    else if(action==='attachment.download')return rooms.download(input)
    else if(action==='collaboration.relay')await this.#partners.allowRelay(input)
    else if(action==='friend.request')result=await rooms.requestFriend(input)
    else if(action==='create'||action==='archive'||chatActions.some(prefix=>action.startsWith(prefix))){
      const created=await rooms.directory(action,input,action==='agent.create'?this.#profiles.creation(input):undefined)
      if(created){
        await this.#refresh(true)
        await rooms.focus(created)
        result={conversationId:created}
      }
    }else if(action==='task.prompt.list'||action==='task.prompt.switch'){
      const room=rooms.room(input.conversationId)
      const taskId=string(input.taskId,192)
      const project=this.#automation.view(room.id)
      const task=project?.tasks.find(t=>t.id===taskId)
      const actor=rooms.state.agents.find(a=>a.id===task?.assigneeId)
      if(!isProject(room)||room.asAgentId||room.ownerId!==this.#self||!task||!actor||
        actor.ownerId!==this.#self||actor.manager||!room.agentIds.includes(actor.id)){
        throw new UserError('只能查看或切换本人智能体负责的本项目任务提示词')
      }
      if(project?.status!=='active'||['accepted','delivered','cancelled'].includes(task.status)){
        throw new UserError('项目未在运行或这项任务已经结束')
      }
      if(!this.#canRun(actor.id,room.id))throw new UserError('请先核对本机项目调度资格和成员身份')
      const {views,changed}=this.#brain.prompts.forTask(this.#models.key(room.id,taskId),actor,
        action==='task.prompt.switch'?input:undefined)
      if(!changed)return views
      result=views
    }else if(action==='task.model'){
      const room=rooms.room(input.conversationId)
      const taskId=string(input.taskId,192)
      const task=this.#automation.view(room.id)?.tasks.find(t=>t.id===taskId)
      if(!isProject(room)||room.ownerId!==this.#self||room.asAgentId||room.staleMemberIds?.length||!task||
        !rooms.state.agents.some(a=>a.id===task.assigneeId&&a.ownerId===this.#self&&!a.manager&&room.agentIds.includes(a.id))){
        throw new UserError('只能调整本人智能体负责的本项目任务')
      }
      if(!this.#canRun(task.assigneeId,room.id))throw new UserError('请先核对本机项目调度资格')
      if(task.status==='running')throw new UserError('任务正在运行，请先暂停再更换模型。')
      if(['accepted','delivered','cancelled'].includes(task.status))throw new UserError('这项任务已经结束。')
      this.#brain.setTaskModel(room.id,taskId,input)
    }else if(action.startsWith('project.')){
      if(action==='project.direct')throw new UserError('请从群内原消息发起指派')
      if(action==='project.accept'&&this.#install.managerReview)
        throw new UserError('项目成果由本群 AI 管理员审核并交付，不能人工验收。')
      const room=rooms.room(input.conversationId)
      if(!isProject(room)||room.ownerId!==this.#self||room.asAgentId)throw new UserError('需要项目派工权限')
      if(action==='project.suggestPlan'){
        const current=()=>settings(this.#db,this.#install,this.#self)
        return suggestPlan(input,{
          systemRoles:this.#roles,
          rooms,self:this.#self,live:()=>this.#live&&this.#online,settings:current,
          view:group=>this.#automation.view(group),
          catalogRevision:()=>modelCatalog(this.#db,this.#install,this.#self,current().model).revision,
          canRun:group=>this.#control.status(group).canRun&&this.#control.hasLocalProgress(group),
          authorize:group=>this.#control.authorize(group,'dispatch'),
          signal:this.#stopDrafts.signal,port:this.#modelPort,
        })
      }
      if(action==='project.reviewDuplicates'){
        id(input.requestId)
        if(rooms.activeId!==room.id)throw new UserError('请打开要检查的项目群后再确认')
        if(!this.#duplicates.available(room.id))throw new UserError('请核对本群调度资格，并在本机模型设置中启用任务审查')
      }
      if(action==='project.pausePrivate'||action==='project.relayPause'){
        const chat=rooms.room(input.privateConversationId)
        if(chat.kind!=='ai'||chat.memberIds.length!==1||chat.memberIds[0]!==this.#self||
          chat.agentIds.length!==1||chat.agentIds[0]!==input.agentId||
          !rooms.state.agents.some(a=>a.id===input.agentId&&a.ownerId===this.#self&&!a.manager)){
          throw new UserError('请从对应智能体的本人私聊中发起')
        }
      }
      const view=this.#automation.view(room.id)
      const before=view?.tasks.find(t=>t.id===input.taskId)
      if(action==='project.reply'&&(input.replyMessageId!==undefined||!this.#online||rooms.activeId!==room.id||room.staleMemberIds?.length||
        !before||!room.agentIds.includes(before.assigneeId)||!this.#canRun(before.assigneeId,room.id))){
        throw new UserError('请在本群核对当前调度资格和原执行者后再回复')
      }
      let runId:string|undefined
      if(action==='project.revise'&&input.corrected===true&&before?.sourceMessageId&&before.version==='v1'&&input.version===before.version){
        // Missing historical evidence must never prevent the owner from editing.
        try {runId=this.#automation.submittedRun(room.id,before)} catch {}
      }
      if(action==='project.reviewDispute'||(action==='project.proposeGoal'&&input.messageId!==undefined)){
        const source=rooms.publicSource(room,input.messageId)
        result=action==='project.reviewDispute'?await this.#automation.reviewFromMessage(input,source)
          :await this.#automation.proposeFromMessage(input,source)
      }else result=await this.#automation.command(action,input)
      if(before&&view){
        // A retried edit can return its old receipt while a newer draft is already visible.
        if(action==='project.accept'||(action==='project.revise'&&before.version&&result&&typeof result==='object'&&
          'version' in result&&result.version==='v'+(Number(before.version.slice(1))+1))){
          const after=this.#automation.view(room.id)
          const next=after?.tasks.find(t=>t.id===before.id)
          if(action==='project.revise'&&result&&typeof result==='object'&&'taskId' in result&&typeof result.taskId==='string'&&before.id!==result.taskId){
            this.#learning.linkRevision(room.id,before.id,result.taskId)
          }
          const accepted=action==='project.accept'&&after&&next
          void this.#learning.observe(accepted?after:view,accepted?next:before,accepted?'accepted':input.corrected===true?'corrected':'changed',runId)
            .catch(()=>{this.#notice='任务状态已保存，经验整理待复核'})
        }
        if((action==='project.accept'||action==='project.deliver'||action==='project.reconcile')&&result&&typeof result==='object'&&
           'deliveryId' in result&&typeof result.deliveryId==='string'&&result.deliveryId)this.#temporary.finishTask(room.id,before.id)
      }
    }else if(action.startsWith('skill.'))result=await this.#learning.command(action,input)
    else if(action.startsWith('control.')){
      if(action==='control.rebuildManager'){
        const room=rooms.room(input.conversationId)
        if(!isProject(room)||!this.#online||room.ownerId!==this.#self||room.asAgentId||
          room.staleMemberIds?.length||this.#automation.view(room.id)?.status!=='active'){
          throw new UserError('请在项目运行期间由在线群主核对身份后重建管理员')
        }
      }
      result=await this.#control.command(action,input)
    }
    else if(action.startsWith('memory.'))result=await this.#library.command(action,input)
    else if(action.startsWith('knowledge.sync.')){
      if(!this.#online)throw new UserError('请联网核对跨设备资料的授权')
      result=await this.#knowledgeSync.command(action,input)
    }
    else if(action.startsWith('knowledge.')||action.startsWith('mcp.')){
      result=await this.#brain.manage(action,input)
      if(action==='knowledge.remove'){
        try{await this.#knowledgeSync.removed(id(input.id))}
        catch{this.#notice='本机资料已移除，跨设备撤回尚未确认，请联网后核对'}
      }
    }
    else throw new UserError('不支持此项操作')
    const label=action==='project.deliver'&&!this.#install.managerReview?'确认交付':commandLabel[action]
    if(label){
      const room=rooms.state.conversations.find(r=>r.id===input.conversationId)
      logEvent(this.#db,label,'已处理',room?.title,typeof input.taskId==='string'?input.taskId:undefined,
        undefined,room?.id,room?.membershipId)
    }
    this.invalidate()
    return result
  }

  async #react(m:PlainMessage,questionTaskId?:string){
    const room=this.#rooms.room(m.conversationId)
    if(m.agentId||m.mode!=='message'||m.senderId!==this.#self)return
    if(isProject(room)&&this.#automation.view(room.id)?.status==='closed')return
    if(m.status!=='sent'||room.revision!==m.revision)throw new UserError('会话成员或权限已变化，原消息只作记录，请重新确认派工范围。')
    const data=m.data as {assignment?:string}|undefined
    if(isProject(room)&&room.ownerId===this.#self&&!questionTaskId){
      this.#flows.run(this.#flowKey(room.id,m.id,true),()=>flowEvent({kind:'request',title:'收到群消息',
        note:data?.assignment?'按指定成员派发':'交给本群管理员判断如何处理'}))
    }
    if(isProject(room)&&room.ownerId===this.#self&&m.replyTo){
      const pending=this.#automation.pendingQuestion(room.id,m.replyTo)
      if(pending&&(!questionTaskId||pending.taskId===questionTaskId)){
        const {taskId,version,expectedAssigneeId,sourceMessageId}=pending
        const assigned=this.#automation.managerAssigned(room.id,taskId,sourceMessageId,expectedAssigneeId)
        if(!this.#canRun(expectedAssigneeId,room.id)||!isTaskReply(this.#rooms,m,sourceMessageId,expectedAssigneeId,assigned)){
          throw new UserError('消息已发送，暂时无法确认原提问或执行资格，请查看任务详情。')
        }
        await this.#automation.command('project.reply',{conversationId:room.id,taskId,version,expectedAssigneeId,
          text:m.text,requestId:m.id,replyMessageId:m.id})
        logEvent(this.#db,'群内回复任务并继续','已处理',room.title,taskId,undefined,room.id,room.membershipId)
        return
      }
      // A replay of an already consumed reply must never become a new
      // question to the manager, even if the new round is running.
      if(questionTaskId)return
    }
    if(isProject(room)&&data?.assignment&&room.ownerId===this.#self){
      const actor=this.#rooms.state.agents.find(a=>a.id===data.assignment)
      if(!actor||!room.agentIds.includes(actor.id))throw new UserError('成员已改变，请重新核对分工')
      if(actor.ownerId!==this.#self)return this.#partners.delegate(m,actor.id)
      if(actor.manager)return
      await this.#automation.command('project.direct',{conversationId:room.id,requestId:m.id,text:m.text,agentId:actor.id,replyTo:m.replyTo})
      return
    }
    if(isProject(room)&&this.#self===room.ownerId&&!m.attachmentIds?.length){
      await this.#automation.observe(room.id,{id:m.id,text:m.text,authorId:m.senderId,replyTo:m.replyTo})
      return
    }
    if(room.kind!=='ai'||room.memberIds.length!==1)return
    const actor=this.#rooms.state.agents.find(a=>a.id===room.agentIds[0]&&a.ownerId===this.#self)
    if(!actor||this.#jobs.has(m.id))return
    const clientId=digest('reply:'+m.id)
    const client=this.#client
    const history=client.recent(room.id,500)
    if(history.some(answer=>answer.clientId===clientId))return
    const {privateHistoryLimit}=customizationOf(this.#savedSettings())
    const message:Message={id:clientId,conversationId:room.id,senderId:actor.ownerId,senderName:actor.name,
      agentId:actor.id,role:actor.role,text:'正在处理…',seq:0,mine:false,status:'generating',createdAt:Date.now()}
    const sameRoom=(state:ChatState,latest=false)=>state.conversations.some(r=>r.id===room.id&&r.kind==='ai'&&
      r.ownerId===this.#self&&r.memberIds.length===1&&r.agentIds.length===1&&r.agentIds[0]===actor.id&&
      !r.asAgentId&&!r.staleMemberIds?.length&&r.membershipId===room.membershipId&&r.revision===m.revision&&
      (!latest||r.lastSeq===m.seq))
    const current=()=>this.#live&&this.#online&&client.session.trusted&&!client.session.locked&&
      client.session.accountId===this.#self&&sameRoom(this.#rooms.state)&&
      !client.recent(room.id,500).some(row=>row.clientId===clientId||row.seq>m.seq)&&
      inlineAssignment(this.#rooms,{conversationId:room.id,messageId:m.id,actorId:actor.id,seq:m.seq},m.text)
    const authorize=async()=>current()&&sameRoom(await client.call<ChatState>('chat.state',{}),true)&&current()
    const job=this.#brain.answer({requestId:m.id,actorId:actor.id,scopeId:this.#self,prompt:m.text,
      sourceConversationId:m.conversationId,
      ...(!m.replyTo&&!m.attachmentIds?.length&&{originalOwnerTurn:true as const}),
      ...(m.attachmentIds?.length&&{sourceMessageId:m.id,sourceSeq:m.seq}),
      history:privateHistoryLimit?history.filter(row=>row.seq<m.seq&&row.mode!=='forward').slice(-privateHistoryLimit)
        .map(({text,agentId,status})=>({text,agentId,status:status==='sent'?'sent':'pending'})):[]},
      undefined,m.attachmentIds?.length?undefined:{authorize,current})
      .then(async text=>{
        if(this.#live)await client.send(room.id,text,{agentId:actor.id,replyTo:m.id,clientId,expectedRevision:room.revision})
      }).catch(error=>{
        if(!this.#live)return
        this.#notice=error instanceof UserError?error.message:'答复未完成，请检查模型和当前会话'
        logEvent(this.#db,'智能体答复','待核对')
      }).finally(()=>{this.#jobs.delete(m.id);this.invalidate()})
    this.#jobs.set(m.id,{message,job})
  }

  /** A human reconnect is a new, authenticated read. It never waits behind
   * an older poll, replays a mutation or manufactures a logged-in session. */
  async reconnect(){
    if(!this.#live||!this.#started)throw new UserError('请等待账号初始化')
    const generation=++this.#connectionGeneration
    try{
      await this.#client.call('auth.me')
    }catch(error){
      if(!networkError(error))throw error
      if(this.#live&&generation===this.#connectionGeneration)this.#online=false
      return false
    }
    if(!this.#live||generation!==this.#connectionGeneration)return false
    this.#online=true
    this.invalidate()
    // The old poll may be waiting on another service. Start catch-up as
    // soon as its directory can safely be replaced.
    const resume=()=>{if(this.#live&&generation===this.#connectionGeneration)this.#backgroundRefresh()}
    const pending=this.#background??this.#sync
    if(pending)void pending.then(resume,resume)
    else resume()
    return true
  }

  async refreshView(){
    await this.#refresh()
    return this.#online
  }

  async project(out:AppState){
    await this.refreshView()
    this.projectLocal(out)
  }

  projectLocal(out:AppState){
    if(!this.#live)throw new UserError('会话已结束')
    out.interactiveDirectory=true
    out.directoryOutbox=this.#directoryOutbox.view()
    out.autoSyncMessages=true
    out.systemRoleRevisions=this.#roles.revisions()
    const rooms=this.#rooms,state=rooms.state,client=this.#client
    out.online=this.#online
    out.canAskOffline=client.canAskOffline()
    out.identityNotices=this.#online?identityNotices(client,state):[]
    out.friends=state.friends
    out.requests=state.requests
    out.agents=displayCards(this.#db,this.#install.master,this.#self,state.agents)
    this.#profiles.project(out,state.agents)
    out.links=state.links
    out.collaborations=state.collaborations
    out.relayApproved=state.relayDevices?.map(row=>row.grantId)??[]
    out.relayEnabled=this.#partners.relayEnabled()
    const sending=this.#delivery.ids
    if(sending.length)out.sendingIds=sending
    const drafts=client.outbox().filter(m=>this.#userDraft(m))
    if(drafts.length>1){
      const order=new Map(drafts.map(m=>[m.clientId,this.#intent(m.clientId)?.order??0]))
      drafts.sort((a,b)=>order.get(a.clientId)!-order.get(b.clientId)!)
    }
    const previews=new Map<string,PlainMessage>()
    for(const m of drafts){
      if(this.#delivery.has(m.clientId)&&m.authoredAt>=(previews.get(m.conversationId)?.authoredAt??0)){
        previews.set(m.conversationId,m)
      }
    }
    out.conversations=state.conversations.map(r=>{
      const directInstall=this.#brain.market.directInstall(r.id)
      const view=rooms.view(r)
      const preview=previews.get(r.id)
      if(preview&&!view.viewerMembershipStale&&this.#intent(preview.clientId)?.membershipId===r.membershipId){
        view.lastAt=Math.max(view.lastAt,preview.authoredAt)
        view.lastText='[发送中] '+preview.text.slice(0,120)
      }
      return {...view,...(directInstall!==undefined&&{directInstall})}
    }).sort((a,b)=>b.lastAt-a.lastAt)
    out.activeId=rooms.activeId
    const requests=this.#brain.market.list().filter(item=>out.conversations.some(room=>
      room.id===item.conversationId&&room.ownerId===this.#self&&!room.asAgentId&&!room.viewerMembershipStale&&
      room.agentIds.includes(item.actorId)))
    out.mcpRequests=requests.filter((item,i)=>i<12||['searching','pending','installing'].includes(item.status))
    out.mcpWeatherAccess=this.#brain.market.weatherAccess
    out.mcpResearchAccess=this.#brain.market.researchAccess
    for(const row of requests)if(row.status==='pending'){
      out.todos.push({id:'mcp:'+row.id,title:row.actorName+' 申请安装 · '+row.query,
        conversationId:row.conversationId,...(row.taskId&&{taskId:row.taskId})})
    }
    if(rooms.activeId){
      out.messages=client.recent(rooms.activeId,500).map(m=>rooms.projectMessage(m))
      for(const [requestId,{message}] of this.#jobs)if(message.conversationId===rooms.activeId&&
        !out.messages.some(m=>m.replyTo&&message.id===digest('reply:'+m.replyTo))){
        const reconnecting=this.#brain.reconnection(this.#self,message.agentId!,{requestId})
        out.messages.push(reconnecting?{...message,reconnecting,text:reconnectText(reconnecting)}:message)
      }
      for(const m of client.personalMessages(rooms.activeId))out.messages.push(rooms.projectMessage(m))
      out.messages.sort((a,b)=>a.seq&&b.seq?a.seq-b.seq:a.createdAt-b.createdAt)
    }
    for(const r of out.conversations.filter(isProject)){
      if(r.ownerId!==this.#self||r.asAgentId||r.viewerMembershipStale)continue
      const view=this.#automation.view(r.id)
      if(!view)continue
      const control=this.#control.status(r.id)
      if(view.status!=='closed'&&!this.#control.hasLocalProgress(r.id)){
        // ensure() also creates a placeholder on sibling devices. Keep local
        // task records for inspection without advertising stale approvals or todos.
        out.projects.push({conversationId:r.id,status:view.status,goal:'',progressPending:true,
          tasks:view.tasks.map(({plan:_,...task})=>task),events:[],control})
        continue
      }
      let components
      if(r.ownerId===this.#self&&view.status==='active'){
        try{components=this.#library.components(r.id,this.#automation)}
        catch{ /* Keep chat available while this device has no verified matching components. */ }
      }
      const managerReply=view.status==='active'&&this.#manager.status(r.id,r.managerId)
      out.projects.push({...view,...(managerReply&&{managerReply}),...(components&&{components}),schedules:this.#schedules.view(r.id),control,
        ...(r.kind==='task'&&{invitations:this.#invitations.view(r.id)}),tasks:view.tasks.map(task=>{
        const reconnecting=task.status==='running'&&this.#brain.reconnection(r.id,task.assigneeId,{taskId:task.id})
        if(reconnecting)task={...task,reconnecting}
        else if(task.status==='running'&&this.#brain.thinking(r.id,task.assigneeId,{taskId:task.id}))task={...task,thinking:true}
        const modelOverride=this.#brain.taskModel(r.id,task.id)
        if(!['accepted','cancelled','delivered'].includes(task.status)&&
          this.#brain.prompts.needsSelection(this.#models.key(r.id,task.id))){
          task={...task,promptSelectionRequired:true,...(task.reason===promptNotice&&{reason:undefined})}
        }else if(task.status==='failed'&&task.reason===promptNotice){
          task={...task,reason:'提示词已确认，请重试任务'}
        }
        const modelNotice=/^(接管后请明确选择本任务的模型|本任务授权的模型服务已变化)/.test(task.reason??'')
        if(['waiting','assigned','paused','awaitingReply','failed'].includes(task.status)&&this.#models.needsSelection(r.id,task.id,this.#settings)){
          return {...task,...(modelOverride&&{modelOverride}),...(modelNotice&&{reason:undefined}),modelSelectionRequired:true}
        }
        if(task.status==='failed'&&modelNotice){
          return {...task,...(modelOverride&&{modelOverride}),reason:'模型设置已更新，请重试任务'}
        }
        return modelOverride?{...task,modelOverride}:task
      })})
      for(const plan of view.pendingPlans??[]){
        if(plan.steps.length)out.todos.push({id:r.id+':review:'+plan.id,title:'待审批计划 · '+plan.steps.length+' 项',
          conversationId:r.id,taskId:plan.steps[0].taskId})
      }
      for(const task of view.tasks){
        if(!['submitted','awaitingReply','paused','failed','accepted'].includes(task.status))continue
        if(view.managerReview&&task.status==='submitted'&&task.managerReview?.state!=='blocked')continue
        const title=task.managerReview?.state==='blocked'?'管理员审核受阻 · '+task.title:task.title
        out.todos.push({id:r.id+':'+task.id,title,conversationId:r.id,taskId:task.id})
      }
    }
    const active=state.conversations.find(r=>r.id===rooms.activeId)
    if(active&&!active.staleMemberIds?.includes(this.#self)){
      for(const m of drafts.filter(m=>m.conversationId===active.id).sort((a,b)=>a.authoredAt-b.authoredAt)){
        const intent=this.#intent(m.clientId)
        if(!intent?.background||intent.membershipId!==active.membershipId)continue
        const message=rooms.projectMessage(m)
        if(this.#delivery.has(m.clientId))message.status='sending'
        out.messages.push({...message,clientId:m.clientId})
      }
    }
    out.outbox=drafts.filter(m=>!this.#delivery.has(m.clientId)).map(m=>{
      const projected=rooms.projectMessage(m)
      const intent=this.#intent(m.clientId)
      const editBlocked=m.status==='queued'?rooms.editBlocked(m):undefined
      return {id:m.clientId,conversationId:m.conversationId,text:m.text,
        ...(m.replyTo&&{replyTo:m.replyTo}),...(editBlocked&&{editBlocked}),
        ...(intent?.autoSync&&{autoSync:true as const}),...(intent?.syncIssue&&{syncIssue:intent.syncIssue}),
        ...(this.#audienceChanged(m)&&{audienceChanged:true}),
        ...(projected.assigneeId&&{assigneeId:projected.assigneeId}),
        ...(m.mode==='forward'&&{forwarded:true}),
        ...(m.attachmentIds?.length&&{attachment:projected.attachment}),
        createdAt:m.authoredAt,status:m.status==='unknown'?'checking':'pending'}
    })
    out.memories=this.#library.view()
    const memoryOutbox=this.#library.outbox()
    if(memoryOutbox.length)out.memoryOutbox=memoryOutbox
    out.extractions=this.#library.extractions(rooms.activeId)
    out.knowledgeSync=this.#knowledgeSync.view(this.#online)
    const latest=settings(this.#db,this.#install,this.#self)
    if(!isDeepStrictEqual(this.#settings.model,latest.model))this.#featured.modelChanged()
    if(this.#settings.workspace!==latest.workspace){
      try{
        this.#automation.setWorkspace(latest.workspace)
        cancelBackupRestore(rooms)
      }catch{
        latest.workspace=this.#settings.workspace
        this.#notice='正在使用原工作目录，当前任务结束后会重新核对新目录。'
      }
    }
    const preferencesChanged=!isDeepStrictEqual(this.#settings.customization,latest.customization)
    this.#settings=latest
    if(preferencesChanged)this.#featured.sourcesChanged()
    out.settings=structuredClone(this.#settings)
    out.modelCatalog=this.#modelTests.project(modelCatalog(this.#db,this.#install,this.#self,this.#settings.model))
    out.prompts=this.#brain.prompts.list()
    out.skills=this.#learning.list()
    // A learned report trial can check two consecutive model samples.
    if(this.#install.modelPort?.timeoutMs)out.skillTrialBudgetMs=2*this.#install.modelPort.timeoutMs
    else if(activeModelRole(this.#settings.model,'experience')&&
      ['api','codex'].includes(modelSelection(this.#settings.model,'experience').provider))out.skillTrialBudgetMs=360_000
    out.knowledge=this.#brain.knowledge.sources(this.#self).map(k=>({id:k.sourceId,title:k.title,
      status:{complete:'已精读',partial:'待补齐',conflict:'存在分歧'}[k.state],chapters:k.chapters.length}))
    out.tools=[{name:'查找工具',description:'按任务查找获准的工具，选中后加载定义。'+(embeddingInfo().warning??embeddingInfo().label)},
      ...featuredTools.map(({name,description})=>({name,description})),
      {name:'查找技能',description:'在本人智能体会话中按关键词查询，精选未命中时联网获取公开目录。'}]
    out.records=workLog(this.#db,this.#recordAccess()).slice(0,500)
    out.notice=this.#notice
    this.#notice=undefined
  }

  #stopPolling(){
    this.#live=false
    this.#delivery.stop()
    this.#reactions.stop()
    this.#receipts.close()
    this.#feedback.close()
    this.#modelTests.clear()
    this.#stopDrafts.abort()
    this.#featured?.close()
    if(this.#timer)clearInterval(this.#timer)
    if(this.#relayWake)clearTimeout(this.#relayWake)
  }

  interrupt():void{
    this.#stopPolling()
    if(this.#rooms)cancelBackupRestore(this.#rooms)
    this.#partners?.close()
    this.#brain?.interrupt()
    this.#learning?.interrupt()
    this.#knowledgeSync?.close()
    this.#library?.close()
  }

  async close(){
    this.#stopPolling()
    this.#brain?.interrupt()
    await Promise.allSettled(this.#directoryWrites.values())
    await this.#directoryOutbox?.drain()
    await this.#delivery.drain()
    this.#partners?.close()
    this.#knowledgeSync?.close()
    this.#temporary?.close()
    this.#library?.close()
    this.#control?.close()
    this.#automation?.stop()
    await this.#library?.drainExtractions()
    await Promise.allSettled([this.#background,this.#checking,this.#sync,this.#reactions.drain(),this.#duplicates?.close(),...this.#backfill.values(),this.#learning?.close(),this.#brain?.close(),this.#automation?.idle(),...[...this.#jobs.values()].map(w=>w.job)])
    this.#jobs.clear()
    this.#roles.close()
    this.#flows.close()
  }
}
