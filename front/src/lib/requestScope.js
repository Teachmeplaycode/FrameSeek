// Only the user's own words can narrow this turn. Shared examples in backend/tests/agent.
const QUOTED = /“[^”]*”|「[^」]*」|‘[^’]*’|"[^"]*"|`[^`]*`|『[^』]*』|'[^']*'/g
const KEEP_LOCAL = /(?:不能|不得|不许|不准|禁止|别让|不要让).{0,5}离开(?:我的|本地|本机|这台)?(?:设备|电脑|手机|本机)/
const DEVICE = /(?:只|仅|全程|完全)(?:能|允许|限|需|可以)?(?:在|用|使用|留在)?(?:本机|本地(?:设备|电脑|手机)?|设备本地|设备端|端侧|离线|(?:这台|这部|我的|当前)?(?:设备|电脑|手机))(?:上|内|里)?(?:离线|进行)?(?:分析|处理|运行|识别|模型|计算|完成|保存|$|[，,。；;！!])/
const NO_TRANSFER = /(?:不要|不能|不许|不允许|禁止|请勿|别|不得|严禁)(?:再)?(?:(?:把|将)(?:我的|本次|当前|这段|这张)?(?:内容|视频|文件|截图|图片|数据|素材|原片|信息))?(?:调用|使用|交给|提供给|发送?[到至给往]|传[输送]?[到至给往]|同步[到至])?(?:上传|外传|上云|云端|云模型|云服务|服务器|远程模型|远端模型)/
const NO_SEND = /(?:禁止|别|请勿|不能|不要|不允许|不得)(?:再)?(?:发送?|传[输送]?|同步)(?:我的|本次|当前|这段|这张)?(?:内容|视频|文件|截图|图片|数据|素材|原片|信息)[至给到往](?:云端|云模型|云服务|服务器|远程模型|远端模型)/
const NO_NETWORK = /(?:严禁|禁止|请勿|别|不要|不许|不准|不能|不得|不用|无需|不必|不需要|不允许|不)(?:再|去|用|调用|使用|进行|通过|借助|拿)?(?:访问|连接|连上|接入|连|查阅|查找|查询|检索|搜索|搜|查|参考|引用)?(?:任何形式的|任何|一切|其他)?(?:网络|互联网|外网|外部|站外|第三方(?:搜索|检索|资料|信息|来源|工具|服务))/
const OFFLINE = /(?:别|不要|不许|不准|不能|不得|不用|无需|不必|不需要|禁止|请勿|不)(?:再|去|用|调用|使用|做|进行)?(?:联网|上网|网络|(?:在|到)?网上(?:搜|查|找|检索)|外搜|查证|查资料|查外部|搜索外部|外部检索|外部搜索|检索外部|搜外部|搜索(?:$|[，,。])|(?:查|搜|查询|搜索|检索|查找)(?:任何|一切)?(?:网络资料|(?:网页|网站)[和或与及、](?:学术)?(?:论文|文献)|(?:学术)?(?:文献|论文)[和或与及、](?:网站|网页)))|(?:只|仅)(?:能|允许|需|需要)?(?:看|用|使用|依据|限|参考|基于|根据|分析|复述|读)(?:本次|现有|当前|已有|该|这[段个份张部]?)?(?:视频|素材|画面|原片|片中|原文|原话|截图|转写|字幕|图片|内容)|复述.{0,8}(?:视频|字幕|原话|原文)/
const NO_WEB = /(?:别|不要|不用|无需|禁止|不必|不需要|请勿|不)(?:再|去|用|使用)?(?:查|搜|查找|搜索|检索|浏览|访问|打开)?(?:任何|一切)?(?:网页|网站|互联网|浏览器)|(?:只|仅)(?:搜|查|搜索|检索)(?:论文|文献)/
const NO_PAPERS = /(?:别|不要|不用|无需|禁止|不必|不需要|请勿|不)(?:再|去|用|使用)?(?:查|搜|查找|搜索|检索|浏览|访问)?(?:任何|一切)?(?:学术)?(?:论文|文献)|(?:只|仅)(?:搜|查|搜索|检索)(?:网页|官网)/
const LOCATE = /(?:出现|入镜|出镜|露面|经过|离开画面).{0,14}(?:时间|第几|几秒|几分|哪|那一|何时|位置|过吗|几次|片段|镜头)|(?:时间点|第几|几[分秒]|哪[个一段里帧]|那一|何时|什么时候|后来|再次|几次|最后|最早|首次|第一次|定位|找[到出下]|找一下).{0,18}(?:出现|入镜|出镜|露面|经过|离开画面)|(?:截图|图中|图里|图片|这[个人辆只张台款]).{0,18}(?:几秒|哪一?秒|哪一?帧|哪段视频|哪个镜头|哪个时间|哪一段|哪个片段|哪个时刻|什么时间点|时间戳|对应的?(?:时间|哪段|哪一段))/
const FIND_TARGET = /(?:^|帮我|请|(?:视频|原片|画面|片|录像)[里中内])(?:查找|寻找|找一?下|找出|找到|找|定位)(?:截图|图里|图中|图片|这个|这辆|这张|这只|这台|这款)/
const TARGET_FACT = /上市|发布|发售|售价|价格|指导价|报价|多少钱|原始出处|的(?:资料|来源|出处|背景|作者)/
const OUTSIDE = /官网|论文|文献|联网|上网|外部|网上|全网|官方(?:资料|网站|售价|价格|报价)|公开(?:资料|信息|来源|报道|数据)|查(?:一下)?(?:资料|来源|出处|价格)|(?:给出|给我|提供)(?:资料|来源|出处|依据)|(?:核实|核查|查证).{0,28}(?:真实性|是否属实|是否正确|上市时间)/

const TOOL_HELP = /(?:科普核查|核实|论文检索|文献检索|联网搜索|查证)(?:工具|功能)?(?:怎么用|如何用|有什么用|什么意思|的用法)|(?:怎么用|如何使用|什么是)(?:科普核查|核实|论文检索|文献检索|联网搜索)/
const VEHICLE_PRICE = /(?:这辆车|这款车|这台车|图中(?:的)?车|该车).{0,12}(?:官网|官方).{0,8}(?:售价|价格|报价|多少钱|指导价)/
// Mirrors request_scope.py. Extra words next to a model require clarification.
const MODEL_YEAR = /(?:19|20)[0-9]{2}[ \t]*年?款/g
const MODEL = /(?:^|[^0-9])((?:19|20)[0-9]{2}[ \t]*年?款[ \t]*(?:小米|特斯拉|Tesla|比亚迪|BYD|理想|极氪|小鹏|宝马|BMW|奔驰|奥迪|大众|丰田|本田|日产|问界|蔚来|智界|享界|吉利|领克|长安|奇瑞|奇瑞风云|现代|保时捷|凯迪拉克|福特|哈弗|坦克|零跑|深蓝|阿维塔|腾势|方程豹|红旗|广汽|埃安|沃尔沃|雷克萨斯|别克|雪佛兰|路虎|极越|马自达)[ \t]*(?:Model[ \t]*[3SYX]|[A-Za-z]{1,5}[.-]?[0-9]{1,4}[A-Za-z]{0,2}|[0-9]{2,4}[A-Za-z]{0,2}|(?:汉|唐|宋|元|秦|海豹|海鸥|海豚|海狮|轩逸|雅阁|凯美瑞|卡罗拉|速腾|帕萨特|迈腾|朗逸|高尔夫|飞度|凯越|极光)(?:[ \t]*(?:EV|DM-i|PLUS|L))?)(?:[ \t]*(?:标准版|专业版|性能版|长续航版|后驱版|四驱版|豪华版|旗舰版|尊贵版|运动版|智驾版|Ultra|Pro|Max|Plus))?)[ \t]*(?=$|[，,；;。！？!?\n])/i

export function needsVehicleModel(question) {
  const text = (question || '').replace(QUOTED, '')
  if (!VEHICLE_PRICE.test(text.replace(/\s+/g, ''))) return false
  return !MODEL.test(text) || text.match(MODEL_YEAR)?.length !== 1
}

export const MODEL_HINT = '请先补充公开车型和年款，例如“车型为 2025 年款小米 SU7 标准版”。不会用截图或车牌搜索。'

function scopeText(question) {
  return (question || '').replace(QUOTED, '').replace(/\s+/g, '').replace(/能不能/g, '能')
}

// “核实” can refer to a time in this video. Only explicit outside facts change that request.
function locating(text) {
  if (OUTSIDE.test(text.replace(NO_NETWORK, '').replace(OFFLINE, ''))) return false
  return LOCATE.test(text) || (FIND_TARGET.test(text) && !TARGET_FACT.test(text))
}

export function wantsScreenshotLookup(question) {
  const text = scopeText(question)
  return !/怎么用|如何用|(?:别|不要|不需要|不用|请勿)(?:查找|找|定位)|为什么/.test(text) && locating(text)
}

export function requestScope(question, { web = true, papers = true, command, skipMatch, investigation } = {}) {
  const text = scopeText(question)
  const deviceOnly = KEEP_LOCAL.test(text) || DEVICE.test(text) || NO_TRANSFER.test(text) || NO_SEND.test(text)
  const sourceOnly = deviceOnly || Boolean(investigation) || skipMatch || NO_NETWORK.test(text) || OFFLINE.test(text)
    || (!command && TOOL_HELP.test(text)) || locating(text) || needsVehicleModel(question)
  return {
    web: !sourceOnly && web && !NO_WEB.test(text) && !(command === '论文' && !papers),
    papers: !sourceOnly && papers && !NO_PAPERS.test(text) && !VEHICLE_PRICE.test(text),
    deviceOnly,
  }
}
