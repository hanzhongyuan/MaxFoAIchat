<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from 'vue'
import { ChevronDown, RefreshCw, Search } from 'lucide-vue-next'
import type { McpInstalled, McpMarketView, McpOffer, McpRequest, McpSearch } from '../../src/shared/mcp-market.ts'
import McpRequestCard from '../components/McpRequestCard.vue'
import { errorText } from '../host.ts'
import type { FeatureProps } from './actions.ts'
import LocalServices from './LocalServices.vue'
import Sheet from './Sheet.vue'

const props = defineProps<FeatureProps>()
const tabs = { find:'找工具', installed:'已安装', requests:'申请记录', permissions:'权限', manual:'手动接入' } as const
type Tab = keyof typeof tabs
const tab = ref<Tab>('find')
const market = shallowRef<McpMarketView>()
const query = ref('')
const result = shallowRef<McpSearch>()
const actorId = ref('')
const removing = shallowRef<McpInstalled>()
const working = ref('')
const error = ref('')
const success = ref('')
const agents = computed(() => props.state.agents.filter(a => a.ownerId === props.state.session?.accountId && !a.manager))
const actor = computed(() => agents.value.find(a => a.id === actorId.value))
const requests = computed(() => market.value?.requests ?? [])
const rooms = computed(() => new Map((props.state.conversations ?? []).map(c=>[c.id,c])))
function scopeTitle(id:string) {
  const room=rooms.value.get(id)
  if (!room) return
  const parent=room.parentId && rooms.value.get(room.parentId)
  return parent ? parent.title+' / '+room.title : room.title
}
const active = (request: McpRequest) => ['pending','installing','searching'].includes(request.status)
const waiting = computed(() => requests.value.filter(active))
const history = computed(() => requests.value.filter(r => !active(r)))
const recommended = computed(() => result.value?.offers.find(o => o.id === result.value?.recommended))
const offers = computed(() => {
  const list = result.value?.offers ?? market.value?.available ?? []
  return recommended.value ? [recommended.value,...list.filter(o => o.id !== recommended.value?.id)] : list
})
const installed = computed(() => market.value?.installed ?? [])
const permissions = [
  { id:'onlineSearch', name:'自动搜索在线目录', detail:'允许工具管理员向官方 MCP 目录发送去标识的通用工具关键词。' },
  { id:'automatic', name:'10 分钟后自动安装', detail:'新申请等待 10 分钟仍未处理时，仅自动安装符合条件的精选只读服务。关闭后已有申请需手动确认，重新开启只对新申请生效。' },
  { id:'weatherAccess', name:'天气数据授权', detail:'允许天气工具向 Open-Meteo 发送待查城市或坐标。免费接口仅限非商业用途。安装本身不会查询天气。' },
] as const
type Permission = typeof permissions[number]['id']
function owns(item: McpInstalled) { return agents.value.find(a => a.id === item.actorId) }
function present(offer: McpOffer) {
  return installed.value.find(item => item.actorId === actorId.value && item.offer.id === offer.id)
}
function weather(offer: McpOffer) { return ['open-meteo','open-meteo-gfs'].includes(offer.id) }
function select(next: Tab) {
  tab.value = next
  if (market.value) error.value = success.value = ''
}
watch(() => agents.value.map(a => a.id).join('/'), () => {
  if (!actor.value) actorId.value = agents.value.length === 1 ? agents.value[0].id : ''
}, {immediate:true})
watch(query, () => { result.value = undefined; error.value = success.value = '' })
watch(actorId, (_, previous) => { if (previous) result.value = undefined; success.value = '' })

// Keep a single request in flight. A poll or an approval card may update the
// installation list while a search is waiting for the tool administrator.
let disposed = false
let reload = false
onBeforeUnmount(() => { disposed = true })
async function read() {
  reload = false
  try {
    const data = await props.command('mcp.market.list',{}) as McpMarketView
    if (!data || ![data.available,data.installed,data.requests].every(Array.isArray) ||
        permissions.some(key => typeof data[key.id] !== 'boolean')) throw new Error('未能读取 MCP 管理信息，请重试。')
    if (!disposed && props.state.online) market.value = data
    return data
  } catch (e) {
    market.value = removing.value = undefined
    throw e
  }
}
async function run(name: string, fn: () => Promise<void>) {
  if (disposed || working.value || !props.state.online) return
  working.value = name
  error.value = success.value = ''
  try { await fn() }
  catch (e) { if (!disposed) error.value = errorText(e) }
  finally {
    working.value = ''
    if (reload && !disposed && props.state.online) refresh()
  }
}
function refresh() {
  if (working.value === 'list') return
  if (working.value) { reload = true; return }
  void run('list',async () => { await read() })
}
watch(() => props.state.online, online => {
  if (online) refresh()
  else {
    market.value = result.value = removing.value = undefined
    error.value = success.value = ''
  }
}, {immediate:true})
watch(() => props.state.mcpRequests?.map(r => [r.id,r.status,r.updatedAt,r.autoInstall].join('/')).join('|'),refresh)
watch(() => props.state.mcpWeatherAccess, value => {
  if (market.value && value !== undefined && market.value.weatherAccess !== value) refresh()
})

function search() {
  const text = query.value.trim()
  const id = actor.value?.id
  if (!text || text.length > 80 || !market.value) return
  void run('search',async () => {
    result.value = undefined
    const response = await props.command('mcp.market.search',{query:text,...(id && {actorId:id})}) as McpSearch
    if (disposed || !props.state.online || id !== actor.value?.id || text !== query.value.trim()) return
    if (!Array.isArray(response?.offers) || typeof response.reason !== 'string') throw new Error('工具管理员没有返回比较结果，请重试。')
    result.value = response
  })
}
function install(offer: McpOffer) {
  const target = actor.value
  if (!target || !offer.installable || present(offer)) return
  void run('install/' + offer.id,async () => {
    const receipt = await props.command('mcp.market.install',{id:offer.id,actorId:target.id}) as McpInstalled
    if (disposed || !props.state.online) return
    await read()
    if (receipt?.actorId !== target.id || receipt.offer?.id !== offer.id || !receipt.verifiedAt || !present(offer)) {
      throw new Error('未能核实安装结果，请查看已安装列表。')
    }
    success.value = '已为' + target.name + '安装并验证「' + offer.name + '」'
  })
}
function change(item: McpInstalled, action: 'refresh'|'enable'|'disable'|'remove') {
  if (!owns(item)) return
  const {actorId,offer} = item
  void run(action,async () => {
    await props.command('mcp.market.change',{id:offer.id,actorId,action})
    if (disposed || !props.state.online) return
    removing.value = undefined
    await read()
    const current = installed.value.find(i => i.actorId === actorId && i.offer.id === offer.id)
    if (action === 'remove' ? !!current : !current || (action === 'refresh' ? !current.verifiedAt : current.enabled !== (action === 'enable'))) {
      throw new Error('操作结果尚未核实，请刷新列表。')
    }
    success.value = '「' + offer.name + '」' + ({refresh:'已验证并刷新',enable:'已启用',disable:'已停用',remove:'已移除'})[action]
  })
}
function toggle(key: Permission) {
  const previous = market.value
  if (!previous) return
  void run('settings',async () => {
    // The host takes all three switches together. Don't restore an old grant
    // after another window or an installation card has changed it.
    const current = await read()
    if (disposed || !props.state.online) return
    if (permissions.some(p => current[p.id] !== previous[p.id])) throw new Error('权限已在其他位置更新，请核对后重试。')
    const {automatic,onlineSearch,weatherAccess} = current
    await props.command('mcp.market.settings',{automatic,onlineSearch,weatherAccess,[key]:!current[key]})
    if (disposed || !props.state.online) return
    const next = await read()
    if (next[key] === current[key]) throw new Error('未能确认设置已更改，请重试。')
    if (key === 'onlineSearch') result.value = undefined
    success.value = '权限已更新'
  })
}
</script>

<template>
  <div class="mf-stack mcp-management">
    <div class="switcher" role="group" aria-label="MCP 功能">
      <button v-for="(name,id) of tabs" :key="id" type="button" :aria-pressed="tab===id"
              :class="{pending:id==='requests' && waiting.length}" @click="select(id)">{{ name }}</button>
    </div>
    <p v-if="!state.online" class="mf-warning" role="status">已离线，连接协作服务后可管理 MCP。</p>
    <div v-else-if="error && !removing" class="mf-warning mf-line" role="alert">
      <span>{{ error }}</span>
      <button v-if="!market" class="mf-link" :disabled="!!working" @click="refresh">重新读取</button>
    </div>
    <p v-else-if="success" class="mf-feedback" role="status">{{ success }}</p>
    <p v-else-if="working==='list' && !market" class="mf-note" role="status">正在读取 MCP…</p>

    <template v-if="tab==='manual'">
      <div><h3>手动接入本机服务</h3><p class="mf-note">先自行启动并核实服务，再展开下方配置，指定只读工具和获准使用的智能体。</p></div>
      <LocalServices class="manual" :state="state" :command="command" />
    </template>
    <template v-else-if="market && state.online">
      <template v-if="tab==='find'">
        <form class="mf-form" role="search" @submit.prevent="search">
          <div class="mf-line target">
            <h3>工具管理员</h3>
            <label v-if="agents.length">安装给
              <select v-model="actorId" :disabled="!!working" aria-label="安装给">
                <option value="">选择智能体</option>
                <option v-for="a in agents" :key="a.id" :value="a.id">{{ a.name }} · {{ a.role }}</option>
              </select>
            </label>
          </div>
          <div class="mf-controls">
            <label class="mf-find"><Search :size="16"/>
              <input v-model="query" type="search" aria-label="告诉工具管理员你的需求" maxlength="80" autocomplete="off"
                     :disabled="!!working" placeholder="例如，帮我比较能查天气的工具">
            </label>
            <button class="mf-btn primary" type="submit" :disabled="!!working || !query.trim()">
              {{ working==='search'?'比较中…':'查找并比较' }}
            </button>
          </div>
          <div class="mf-note">
            <p>查找可能产生模型用量，请勿输入密钥或个人资料。{{ market.onlineSearch?'官方目录只收到通用工具关键词。':'自动搜索在线目录已关闭。' }}</p>
            <p>{{ market.automatic?'智能体的申请 10 分钟未处理时，可自动安装符合条件的精选只读服务。':'已关闭自动安装，申请需手动确认。' }}
              <button type="button" class="mf-link" @click="select('permissions')">调整权限</button>
            </p>
          </div>
        </form>
        <p v-if="!agents.length" class="mf-note">可以先找工具。安装前，请先创建自己的业务智能体。</p>
        <p v-if="working==='search'" role="status" class="mf-feedback">工具管理员正在查找和比较，可能需要几分钟…</p>
        <div v-else class="mf-form">
          <div class="mf-line">
            <h3>{{ result?'比较结果':'精选 MCP' }}</h3>
            <button v-if="result" class="mf-link" @click="query=''">查看精选</button>
            <button v-else-if="waiting.length" class="mf-link" @click="select('requests')">查看 {{ waiting.length }} 项申请</button>
          </div>
          <div v-if="result" role="status" class="comparison">
            <strong v-if="recommended">推荐 {{ recommended.name }}</strong>
            <p v-if="result.reason" class="mf-text">{{ result.reason }}</p>
            <p v-if="result.keyword" class="mf-note">目录关键词 · {{ result.keyword }}</p>
            <p v-if="result.notice" class="mf-note">{{ result.notice }}</p>
          </div>
          <p v-if="!offers.length" class="mf-note">{{ result?'没有找到合适的工具，请换个说法试试。':'暂无精选工具。' }}</p>
          <div v-else class="mf-box">
            <article v-for="offer in offers" :key="offer.id" class="mf-block offer" :aria-label="offer.name">
              <div class="mf-line">
                <h4>{{ offer.name }} <span class="mf-note">{{ offer.version }}</span></h4>
                <button v-if="present(offer)" class="mf-link" :aria-label="'查看 '+offer.name+' 的安装状态'" @click="select('installed')">{{ present(offer)?.enabled?'已安装':'已停用' }}</button>
                <button v-else-if="offer.installable" class="mf-btn" :class="{primary:offer.id===recommended?.id}"
                        :disabled="!!working || !actor" :aria-label="'安装 '+offer.name" @click="install(offer)">
                  {{ working==='install/'+offer.id?'验证中…':'安装' }}
                </button>
                <span v-else class="mf-chip amber">仅供参考</span>
              </div>
              <p>{{ offer.description }}</p>
              <p v-if="offer.kind==='registry' && offer.installable" class="mf-note">安装时联网验证 · {{ offer.source }}</p>
              <p class="mf-note">{{ offer.permission }}</p>
              <p v-if="offer.note || (weather(offer) && !market.weatherAccess)" class="mf-note">
                {{ offer.note }}
                <button v-if="weather(offer) && !market.weatherAccess" class="mf-link" @click="select('permissions')">查看天气权限</button>
              </p>
              <details>
                <summary>来源与工具 <ChevronDown :size="13"/></summary>
                <p>{{ offer.source }}</p>
                <p v-if="offer.tools.length">{{ offer.tools.join('、') }}</p>
              </details>
            </article>
          </div>
        </div>
      </template>

      <template v-if="tab==='installed'">
        <div class="mf-line">
          <h3>已安装 · {{ installed.length }}</h3>
          <button class="mf-link" :disabled="!!working" @click="refresh"><RefreshCw :size="14"/>刷新列表</button>
        </div>
        <div v-if="!installed.length" class="mf-empty">
          <p>还没有为智能体安装精选工具。</p><button class="mf-btn" @click="select('find')">查看精选</button>
        </div>
        <div v-else class="mf-box">
          <article v-for="item in installed" :key="item.actorId+'/'+item.offer.id" class="mf-block offer">
            <div class="mf-line">
              <h4>{{ item.offer.name }} <span class="mf-note">{{ item.offer.version }}</span></h4>
              <span class="mf-chip" :class="{amber:!item.enabled}">{{ item.enabled?'已启用':'已停用' }}</span>
            </div>
            <p>{{ owns(item)?.name || '原智能体已不可用' }} · {{ item.offer.permission }}</p>
            <p class="mf-note">{{ item.verifiedAt?'最近验证 · '+new Date(item.verifiedAt).toLocaleString('zh-CN'):'尚未验证' }}</p>
            <button v-if="weather(item.offer) && !market.weatherAccess" class="mf-link weather" @click="select('permissions')">天气查询未授权，查看权限</button>
            <div class="mf-buttons">
              <button class="mf-btn" :disabled="!!working || !owns(item)" @click="change(item,'refresh')">验证并刷新</button>
              <button class="mf-btn" :disabled="!!working || !owns(item)" @click="change(item,item.enabled?'disable':'enable')">{{ item.enabled?'停用':'启用' }}</button>
              <button class="mf-btn danger" :disabled="!!working || !owns(item)" @click="removing=item; error=''">移除</button>
            </div>
          </article>
        </div>
        <Sheet v-if="removing" title="移除 MCP" :busy="!!working" :error="error" @close="removing=undefined; error=''">
          <p>移除「{{ removing.offer.name }}」后，{{ owns(removing)?.name || '原智能体' }} 将不能再使用它。其他智能体不受影响。</p>
          <template #actions>
            <button class="mf-btn" :disabled="!!working" @click="removing=undefined; error=''">取消</button>
            <button class="mf-btn primary danger" :disabled="!!working || !owns(removing)" @click="change(removing,'remove')">确认移除</button>
          </template>
        </Sheet>
      </template>

      <template v-if="tab==='requests'">
        <div class="mf-line"><h3>进行中 · {{ waiting.length }}</h3>
          <button class="mf-link" :disabled="!!working" @click="refresh"><RefreshCw :size="14"/>刷新申请</button>
        </div>
        <p v-if="!waiting.length" class="mf-note">暂无进行中的申请。</p>
        <McpRequestCard v-for="r in waiting" :key="r.id" :request="r" :command="command"
                        :room="rooms.get(r.conversationId)" :scope-title="scopeTitle(r.conversationId)"
                        :weather-access="state.mcpWeatherAccess ?? market.weatherAccess" @updated="refresh"/>
        <h3 v-if="history.length">历史申请</h3>
        <McpRequestCard v-for="r in history" :key="r.id" :request="r" :command="command"
                        :room="rooms.get(r.conversationId)" :scope-title="scopeTitle(r.conversationId)"
                        :weather-access="state.mcpWeatherAccess ?? market.weatherAccess" @updated="refresh"/>
      </template>

      <template v-if="tab==='permissions'">
        <div><h3>自动处理与数据权限</h3><p class="mf-note">仅自动安装精选只读服务，不会下载或运行陌生软件包中的代码。</p></div>
        <div class="mf-box">
          <label v-for="setting in permissions" :key="setting.id" class="mf-row">
            <span class="mf-copy"><strong>{{ setting.name }}</strong><small>{{ setting.detail }}</small></span>
            <input class="mf-toggle" type="checkbox" role="switch" :aria-label="setting.name" :checked="market[setting.id]"
                   :disabled="!!working" @click.prevent="toggle(setting.id)">
          </label>
        </div>
      </template>
    </template>
  </div>
</template>

<style scoped>
.mcp-management {gap:18px}
.switcher {display:flex; gap:3px; padding:4px; border-radius:10px; background:var(--soft)}
.switcher button {flex:1 0 auto; border-radius:7px; min-height:36px; padding:6px 8px; color:#4c6268}
.switcher button[aria-pressed=true] {background:white; color:var(--accent-hover); box-shadow:0 1px 4px #18282912}
.switcher .pending::after {content:''; display:inline-block; margin-left:3px; width:6px; height:6px; border-radius:50%; background:#cf901c; vertical-align:middle}
.mcp-management .target label {display:flex; flex-wrap:nowrap; align-items:center; white-space:nowrap; font-size:13px; color:var(--muted)}
.target select {max-width:245px}
.comparison {background:#eef8f5; border-radius:10px; padding:12px 15px}
.comparison strong {color:var(--accent-hover)}
.offer {gap:5px}
.offer h4 {flex:1; min-width:0}
.offer summary,.offer details p {color:#566d73; font-size:13px}
.offer summary {display:inline-flex; align-items:center; gap:3px; cursor:pointer}
.offer details[open] svg {transform:rotate(180deg)}
.manual :deep(summary > svg) {display:block}
.weather {justify-self:start}
@media (max-width:550px) {
  .mcp-management {gap:14px}
  .switcher {gap:1px; padding:3px}
  .switcher button {font-size:12px; padding:5px 2px}
  .target label,.target select {width:100%; max-width:100%}
}
</style>
