/** A transparent fallback for exploratory reports. The original request, group
 * goal and any additional requirements always win. This hint never selects a
 * provider, authorizes a call or supplies evidence for a fact. */
export function reportScope(title: string) {
  const text = title.normalize('NFKC').replace(/\s+/gu, '')
  if (!/调研|分析|报告|研究|周报|比较|对比/u.test(text) ||
      /先问|询问我|等我|先确认|不要假设|不做假设|不要自行|不允许|交易指令|买入|卖出|下单|投资建议|我的持仓/u.test(text)) return
  const fallback = '仅用于公开资料的描述性调研。优先遵守原要求、群目标、补充说明及明确的岗位约定。没有指定范围且没有要求先询问时，直接按以下参考口径完成，在报告开头写明采用的假设。不得把参考口径说成用户已确认的信息，也不得据此扩大权限。'
  if (/(?:^|看|下|最近|本周|本月|近一周|上周|近期|分析|调研|查|研究|对|做|写|份|的|请|我|[，,。:])(?:股市|大盘)/u.test(text) && /一周|周报|本周|上周|近[五5]个?交易日/u.test(text) &&
      !/(?:[AH美港日台德英法欧印韩沪深北]股|美国|日本|韩国|欧洲|德国|法国|英国|香港|台湾|印度|新加坡|股市指数|上证|深证|沪深|科创|创业板|北证|纳斯达克|标普|恒生|道琼斯|全球|国际|海外|板块|行业|个股|[0-9]{6})/iu.test(text)) {
    return fallback + '中文股市周报可先按 A 股概览，选择上证指数和沪深300。最近一周按最近五个已收盘交易日，写出具体起止日和计算基准。若题目另有地区、指数或日历周期，按题目执行。只做历史数据分析。'
  }
  if (/类似我们|和我们.{0,8}类似|我们.{0,6}竞品/u.test(text) && /调研|竞品/u.test(text)) {
    return fallback + '若“我们”没有可识别的产品资料，用当前软件 MaxFoAIchat 作为示例参照，写明比较的是人和多个智能体在项目群中协作、派工与审核交付的公开产品。不得声称了解用户公司、私有业务或内部数据。如有具体对象则不用此示例。'
  }
}
