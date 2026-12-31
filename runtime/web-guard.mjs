/**
 * 搜索结果与网页安全识别（纯本地确定性规则，无外部 API 调用、不泄露搜索词）：
 * 1) 木马/钓鱼网站：URL 结构伪装、仿冒品牌同形域名、非官方“官网下载”、可执行文件直链、破解/外挂/关闭杀毒诱导等；
 * 2) 广告/推广：搜索引擎广告位、竞价点击参数、广告跳转域名与招商/带货话术；
 * 3) 虚假消息/低可信：谣言式诱导转发话术、伪科学疗效/保本高收益承诺、非官方站点借权威机构名义背书，并标注来源属性。
 * 风险标签为启发式线索分级而非绝对结论，供助手规避恶意站点与交叉核实信息使用。
 */

const MULTI_SUFFIXES = ['com.cn', 'org.cn', 'net.cn', 'gov.cn', 'edu.cn', 'ac.cn', 'mil.cn', 'co.uk', 'com.au', 'co.jp']

export function hostOf(url) {
  try { return new URL(String(url || '')).hostname.toLowerCase().replace(/^\[|\]$/g, '') } catch { return '' }
}

export function rootDomainOf(hostOrUrl) {
  let host = String(hostOrUrl || '').toLowerCase().trim()
  if (host.includes('://')) host = hostOf(host)
  host = host.replace(/^\[|\]$/g, '').replace(/^www\./, '')
  const parts = host.split('.').filter(Boolean)
  if (parts.length <= 2) return host
  const tail2 = parts.slice(-2).join('.')
  if (MULTI_SUFFIXES.includes(tail2)) return parts.slice(-3).join('.')
  return parts.slice(-2).join('.')
}

const OFFICIAL_SUFFIXES = ['.gov.cn', '.gov', '.edu.cn', '.ac.cn', '.mil.cn']

function isOfficialHost(rawHost) {
  const host = String(rawHost || '').toLowerCase().replace(/^\[|\]$/g, '')
  return OFFICIAL_SUFFIXES.some((sfx) => host === sfx.slice(1) || host.endsWith(sfx))
}

const AUTHORITATIVE_MEDIA_ROOTS = new Set([
  'people.com.cn', 'xinhuanet.com', 'news.cn', 'cctv.com', 'cctv.cn', 'cnr.cn', 'gmw.cn', 'chinanews.com.cn',
  'china.com.cn', 'thepaper.cn', 'caixin.com', 'yicai.com', 'ce.cn', 'stdaily.com', 'reuters.com', 'apnews.com',
  'bbc.com', 'bbc.co.uk', 'bloomberg.com', 'ft.com', 'wsj.com', 'nytimes.com', 'cgtn.com', 'chinadaily.com.cn',
])

const ACADEMIC_ROOTS = new Set([
  'arxiv.org', 'nature.com', 'science.org', 'doi.org', 'nih.gov', 'ncbi.nlm.nih.gov', 'pubmed.ncbi.nlm.nih.gov',
  'cnki.net', 'wanfangdata.com.cn', 'sciencedirect.com', 'springer.com', 'ieee.org', 'acm.org', 'wiley.com',
])

const SELF_MEDIA_RULES = [
  { label: '知乎（社区问答/专栏）', test: (h, p) => h === 'zhihu.com' || h.endsWith('.zhihu.com') },
  { label: '微信公众号（自媒体）', test: (h) => h === 'mp.weixin.qq.com' || h === 'weixin.qq.com' },
  { label: '百家号（自媒体）', test: (h) => h === 'baijiahao.baidu.com' },
  { label: '今日头条（自媒体聚合）', test: (h) => h === 'toutiao.com' || h.endsWith('.toutiao.com') },
  { label: '微博（社交平台）', test: (h) => h === 'weibo.com' || h === 'weibo.cn' || h.endsWith('.weibo.com') },
  { label: 'B站（视频平台）', test: (h) => h === 'bilibili.com' || h.endsWith('.bilibili.com') },
  { label: '抖音（短视频平台）', test: (h) => h === 'douyin.com' || h.endsWith('.douyin.com') },
  { label: '小红书（社区种草）', test: (h) => h === 'xiaohongshu.com' || h.endsWith('.xiaohongshu.com') || h === 'xhslink.com' },
  { label: '贴吧（论坛）', test: (h) => h === 'tieba.baidu.com' },
  { label: 'CSDN（个人技术博客）', test: (h) => h === 'csdn.net' || h.endsWith('.csdn.net') },
  { label: '简书（个人专栏）', test: (h) => h === 'jianshu.com' || h.endsWith('.jianshu.com') },
  { label: '网易号（自媒体）', test: (h, p) => (h === '163.com' || h.endsWith('.163.com')) && p.startsWith('/dy/') },
  { label: '搜狐号（自媒体）', test: (h, p) => h === 'sohu.com' && p.startsWith('/a/') },
  { label: '企鹅号（自媒体）', test: (h, p) => h === 'page.om.qq.com' || (h.endsWith('new.qq.com') && p.startsWith('/omn/')) },
]

const SHORTENER_HOSTS = new Set([
  'bit.ly', 'tinyurl.com', 'is.gd', 't.cn', 'dwz.cn', 'suo.im', 'rb.gy', 'shorturl.at', 'reurl.cc', 't.co',
  'ow.ly', 'u.nu', 'v.gd', 'lnkd.in', 'surl.li', 'cutt.ly',
])

const HIGH_ABUSE_TLDS = new Set([
  'top', 'xyz', 'click', 'link', 'icu', 'loan', 'win', 'bid', 'cam', 'rest', 'fit', 'gq', 'tk', 'ml', 'ga',
  'cf', 'zip', 'mov', 'download', 'stream', 'quest', 'monster', 'pw',
])

const SOFTWARE_OFFICIAL = [
  { names: ['微信'], domains: ['weixin.qq.com', 'qq.com'] },
  { names: ['QQ', 'qq'], domains: ['im.qq.com', 'qq.com', 'pc.qq.com'] },
  { names: ['钉钉'], domains: ['dingtalk.com'] },
  { names: ['百度网盘'], domains: ['pan.baidu.com', 'baidu.com'] },
  { names: ['迅雷'], domains: ['xunlei.com'] },
  { names: ['谷歌浏览器', 'Chrome', 'chrome'], domains: ['google.com', 'google.cn'] },
  { names: ['Steam', 'steam'], domains: ['steampowered.com', 'steamstatic.com'] },
  { names: ['WPS'], domains: ['wps.cn', 'wps.com', 'kingsoft.com'] },
  { names: ['剪映'], domains: ['jianying.com', 'capcut.cn', 'lv.ulikecam.com'] },
  { names: ['7-Zip', '7zip'], domains: ['7-zip.org'] },
  { names: ['VLC'], domains: ['videolan.org'] },
  { names: ['Firefox', '火狐'], domains: ['mozilla.org'] },
  { names: ['ToDesk'], domains: ['todesk.com'] },
  { names: ['向日葵远程'], domains: ['oray.com'] },
]

const BRAND_CORES = [
  'taobao', 'tmall', 'alipay', 'jd', 'baidu', 'qq', 'tencent', 'wechat', 'sina', 'weibo', 'apple', 'microsoft',
  'office365', 'google', 'paypal', 'aliyun', 'cloudflare', 'github', 'binance', 'okx', 'steam', 'epicgames',
]

const EXEC_EXT_RE = /\.(?:exe|msi|scr|bat|cmd|ps1|vbs|vbe|hta|pif|apk|dll)(?:$|[?#])/i

function safeDecode(s) {
  try { return decodeURIComponent(String(s || '')) } catch { return String(s || '') }
}

function editDistance1(a, b) {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0, j = 0, diff = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i += 1; j += 1; continue }
    diff += 1
    if (diff > 1) return false
    if (a.length > b.length) i += 1
    else if (a.length < b.length) j += 1
    else { i += 1; j += 1 }
  }
  return diff + (i < a.length || j < b.length ? 1 : 0) <= 1
}

function domainSourceCategory(url) {
  let u = null
  try { u = new URL(String(url || '')) } catch { return { category: '无效链接', note: '' } }
  const host = u.hostname.toLowerCase().replace(/^www\./, '')
  const root = rootDomainOf(host)
  if (isOfficialHost(host)) return { category: '官方机构', note: '政府/公共事业官方域名' }
  if (AUTHORITATIVE_MEDIA_ROOTS.has(root)) return { category: '权威媒体', note: '主流新闻机构官网' }
  if (ACADEMIC_ROOTS.has(root) || /\.edu$/.test(host)) return { category: '学术/文献', note: '学术出版或文献库站点' }
  const selfMedia = SELF_MEDIA_RULES.find((r) => r.test(host, u.pathname))
  if (selfMedia) return { category: '自媒体/社区', note: `${selfMedia.label}，代表个人观点/转载而非原始权威信源` }
  const PORTAL_ROOTS = new Set(['163.com', 'sina.com.cn', 'sina.cn', 'sohu.com', 'qq.com', 'ifeng.com', '36kr.com', 'huxiu.com', 'ithome.com', 'tmtpost.com', 'thepaper.cn', 'caixin.com'])
  if (PORTAL_ROOTS.has(root)) return { category: '综合门户媒体', note: '门户/商业媒体转载渠道，重要结论建议核对原始公告出处' }
  return { category: '一般网站', note: '' }
}

export function assessUrlRisk(rawUrl, { title = '', snippet = '' } = {}) {
  const s = String(rawUrl || '').trim()
  const reasons = []
  let score = 0
  let u = null
  try { u = new URL(s) } catch { return { level: 'ok', score: 0, reasons: [], host: '' } }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  const root = rootDomainOf(host)
  const labels = host.split('.')
  const tld = labels[labels.length - 1] || ''
  const rawPath = safeDecode(u.pathname + ' ' + u.search)
  const text = `${title} ${snippet} ${rawPath}`
  const isOfficialDomain = isOfficialHost(host)

  if (u.username || u.password || /https?:\/\/[^/]*@/i.test(s)) {
    score += 55
    reasons.push('URL 含「@」用户信息段伪装主机名，浏览器实际访问的是 @ 后面的域名（典型钓鱼伪装）')
  }
  if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    score += 25
    reasons.push('网址直接使用 IP 数字地址而非正式域名')
  }
  if (/[\u0400-\u04FF\u0370-\u03FF]/.test(host)) {
    score += 50
    reasons.push('域名含西里尔/希腊字母，疑似仿冒知名品牌的同形字符钓鱼域名')
  } else if (labels.some((l) => l.startsWith('xn--'))) {
    score += 18
    reasons.push('域名含 Punycode（xn--）编码，需核对是否为同形字符仿冒')
  }
  // 品牌形近仿冒：标签与知名品牌仅 1 字符之差或 0/1/rn 替换（排除品牌本身或子域名含官方后缀）
  const ownLabel = labels.length > 1 ? labels[labels.length - 2] : labels[0] || ''
  if (!isOfficialDomain) {
    const squashed = ownLabel.replace(/rn/g, 'm').replace(/0/g, 'o').replace(/1/g, 'l').replace(/-/g, '')
    for (const brand of BRAND_CORES) {
      if (brand.length < 3 || root === `${brand}.com` || root === `${brand}.cn` || root.endsWith(`.${brand}.com`)) continue
      if ((ownLabel.includes(brand) && new RegExp(`^${brand}[0-9]+$|^[0-9]+${brand}$`).test(ownLabel)) ||
          (squashed !== ownLabel && (squashed === brand || editDistance1(squashed, brand))) ||
          (ownLabel !== brand && editDistance1(ownLabel, brand) && /[0-9-]/.test(ownLabel))) {
        score += 35
        reasons.push(`主域名「${ownLabel}」与知名品牌「${brand}」高度近似，疑似仿冒域名`)
        break
      }
    }
  }
  if (HIGH_ABUSE_TLDS.has(tld)) {
    score += 12
    reasons.push(`.${tld} 后缀被钓鱼/木马站滥用比例偏高（需结合其他特征判断）`)
  }
  if ((host.match(/-/g) || []).length >= 3 || labels.length >= 5) {
    score += 8
    reasons.push('域名层级或连字符异常多（常见于批量生成的钓鱼站点）')
  }
  if (SHORTENER_HOSTS.has(root) || SHORTENER_HOSTS.has(host)) {
    score += 15
    reasons.push('短链接域名隐藏真实落地地址，建议先核实展开后的目标网站')
  }
  const isExecLink = EXEC_EXT_RE.test(u.pathname)
  if (isExecLink) {
    if (isOfficialDomain || host.endsWith('.microsoft.com') || host === 'github.com') {
      score += 5
      reasons.push('链接直接指向可执行程序文件（官方域名），下载后仍应核对数字签名')
    } else {
      score += 52
      reasons.push('非官方域名的链接直接指向可执行程序/安装包（.exe/.msi/.bat/.apk 等），木马风险高')
    }
  }
  const lureHits = [
    [/破解补丁|破解版下载|激活工具|一键激活|注册机|keygen|绿色免安装|免安装破解/i, '破解补丁/激活工具/绿色破解版下载'],
    [/游戏外挂|透视自瞄|游戏辅助工具|刷币软件|盗号软件|远控免杀/i, '外挂辅助/盗号/远控免杀工具'],
  ]
  let lureScore = 0
  for (const [re, label] of lureHits) {
    if (re.test(text)) { lureScore += 25; reasons.push(`命中「${label}」类木马捆绑高发关键词`) }
  }
  if (lureScore) score += Math.min(50, lureScore)
  if (/高速下载|安全下载|极速下载/.test(text) && /破解|绿色版|汉化版|激活|外挂|辅助/.test(text)) {
    score += 20
    reasons.push('「高速下载」与破解/激活/辅助关键词叠加（下载器捆绑木马典型套路）')
  }
  for (const sw of SOFTWARE_OFFICIAL) {
    if (sw.names.some((n) => title.includes(n)) && /官网下载|官方下载|官方网站下载|官方正版/.test(title)) {
      const okHost = sw.domains.some((d) => host === d || host.endsWith(`.${d}`)) || isOfficialDomain
      if (!okHost) {
        score += 30
        reasons.push(`标题自称「${sw.names[0]}官网/官方下载」，但域名并非官方（${root}），疑似假冒官网或第三方下载器陷阱`)
      }
    }
  }
  score = Math.min(100, score)
  const level = score >= 50 ? 'high' : score >= 25 ? 'warn' : 'ok'
  return { level, score, reasons: [...new Set(reasons)].slice(0, 6), host, root, isExecLink }
}

const CLICKBAIT_RULES = [
  /(?:^|[\s。！!])震惊[！!：:]/g,
  /刚刚[！!：:]|速看[！!]|马上删|看完速删|不转不是中国人|紧急扩散/g,
  /紧急通知[：:]|内部消息|内部爆料|惊天秘密/g,
  /99%的人|央视已曝光|央视曝光[！!：:]|国家终于出手|一定要转给|转给家里人/g,
]

const SCAM_PROMISE_RE = /包治百病|药到病除|根治癌症|治愈糖尿病|抗癌神药|祖传秘方|神医祖传|起死回生|稳赚不赔|保本高息|日赚千元|日赚万元|月入十万|百倍收益|内部牛股|必涨牛股|包中彩票|预测开奖号码/g

const AUTHORITY_BORROW_RE = /(?:央视|人民日报|新华社|国家卫健委|卫健委|国务院|央行|工信部|教育部|中科院|世卫组织|世界卫生组织)[^。！？\n]{0,8}(?:证实|宣布|曝光|紧急通知|新规|发声|批准|正式通知)/

const PROMO_RULES = [
  /招商加盟|诚招代理|加盟热线|厂家直销|源头工厂直供|限时抢购|今天下单|点击领取/g,
  /免费领(?:取)?(?:手机|红包|大奖|现金)|0元领|原价\d+现价|买一送一|最后一天优惠/g,
]

export function assessMisinfoText(text, { isTrustedSource = false, sourceCategory = '' } = {}) {
  const reasons = []
  let score = 0
  const t = String(text || '')
  const trusted = isTrustedSource || sourceCategory === '官方机构' || sourceCategory === '权威媒体' || sourceCategory === '学术/文献'
  for (const re of CLICKBAIT_RULES) {
    re.lastIndex = 0
    if (re.test(t)) { score += 16; reasons.push('含「震惊/刚刚/速看/马上删/紧急通知/内部消息/央视曝光」等诱导转发或制造紧迫感的典型谣言标题句式') }
  }
  SCAM_PROMISE_RE.lastIndex = 0
  const scamHits = t.match(SCAM_PROMISE_RE) || []
  if (scamHits.length) {
    score += Math.min(60, scamHits.length * 28)
    reasons.push(`含「${[...new Set(scamHits)].slice(0, 3).join('、')}」等包治百病/保本高收益类虚假或诈骗承诺`)
  }
  AUTHORITY_BORROW_RE.lastIndex = 0
  if (!trusted && AUTHORITY_BORROW_RE.test(t)) {
    if (sourceCategory === '综合门户媒体') {
      score += 10
      reasons.push('综合门户转载的权威信息，建议回溯官方原文出处核对')
    } else {
      score += 30
      reasons.push('借用央视/卫健委/国务院/世卫组织等权威机构名义发布结论，但页面域名并非官方机构或权威媒体（疑似伪造背书/移花接木）')
    }
  }
  const uniq = [...new Set(reasons)]
  score = Math.min(100, score)
  return { score, reasons: uniq, level: score >= 40 ? 'high' : score >= 18 ? 'warn' : 'ok' }
}

export function assessSearchResult(item = {}) {
  const title = String(item.title || '')
  const snippet = String(item.snippet || '')
  const url = String(item.url || '')
  const displayUrl = String(item.displayUrl || '').trim()
  const checkTarget = /^https?:\/\//i.test(displayUrl) ? displayUrl : url
  const src = domainSourceCategory(checkTarget)

  const urlRisk = assessUrlRisk(checkTarget, { title, snippet })
  const mal = urlRisk.level === 'ok' && url !== checkTarget
    ? (() => { const alt = assessUrlRisk(url, { title, snippet }); return alt.level === 'high' ? alt : urlRisk })()
    : urlRisk

  const adReasons = []
  let isAd = item.isAd === true
  if (isAd) adReasons.push('搜索引擎广告位或页面明确标注「广告」')
  const hostsToCheck = [hostOf(url), hostOf(checkTarget)]
  if (hostsToCheck.some((h) => /^(?:www\.)?(?:googleadservices\.com|doubleclick\.net)$/.test(h)) || (hostsToCheck.includes('www.baidu.com') && /\/aclick/i.test(url))) {
    isAd = true
    adReasons.push('链接为广告点击跳转域名')
  }
  const combinedUrls = `${url} ${checkTarget}`
  if (/[?&](?:msclkid|gclid|bdclid)=/i.test(combinedUrls)) {
    isAd = true
    adReasons.push('链接携带竞价推广点击跟踪参数（msclkid/gclid/bdclid）')
  }
  let softAd = false
  if (!isAd) {
    const promoHits = PROMO_RULES.reduce((n, re) => { re.lastIndex = 0; return n + (re.test(title + ' ' + snippet) ? 1 : 0) }, 0)
    if (promoHits >= 1 && (/招商加盟|厂家直销|0元领|买一送一|免费领/.test(title + snippet) || promoHits >= 2)) {
      softAd = true
      adReasons.push('标题/摘要含招商加盟、厂家直销或领大奖等较强营销话术')
    }
  }

  const isTrustedSource = src.category === '官方机构' || src.category === '权威媒体' || src.category === '学术/文献'
  const misinfo = assessMisinfoText(`${title} ${snippet}`, { isTrustedSource, sourceCategory: src.category })

  const tags = []
  if (mal.level === 'high') tags.push('【高风险·疑似木马/钓鱼网站】')
  else if (mal.level === 'warn') tags.push('【链接风险提醒】')
  if (isAd) tags.push('【广告】')
  else if (softAd) tags.push('【疑似推广】')
  if (misinfo.level === 'high') tags.push('【疑似虚假消息】')
  else if (misinfo.level === 'warn') tags.push('【信息可信度存疑】')
  tags.push(`【来源：${src.category}】`)

  const details = [
    ...mal.reasons.map((r) => `链接风险：${r}`),
    ...adReasons.map((r) => `推广识别：${r}`),
    ...misinfo.reasons.map((r) => `内容风险：${r}`),
  ]
  if (!details.length) details.push(src.note ? `来源属性：${src.note}` : '未命中本地木马/广告/谣言高风险规则（不代表内容已被事实核实）')
  return {
    tags,
    isAd,
    softAd,
    malwareLevel: mal.level,
    adLabel: isAd ? '【广告】' : (softAd ? '【疑似推广】' : ''),
    misinfoLevel: misinfo.level,
    sourceCategory: src.category,
    urlRisk: mal,
    misinfo,
    displayLine: `${tags.join('')} ${details.join('；')}`,
  }
}

/** 页面正文与原始 HTML 安全复检（在 web_fetch 抓取成功后调用）。 */
export function assessFetchedPage({ url, title = '', text = '', rawHtml = '' } = {}) {
  const finalRisk = assessUrlRisk(url, { title, snippet: String(text).slice(0, 400) })
  const reasons = []
  let block = finalRisk.level === 'high'
  if (block) reasons.push(...finalRisk.reasons)

  const bodyProbe = `${title}\n${String(text).slice(0, 6000)}`
  const trojanUiRe = /(关闭杀毒软件|退出杀毒软件|关闭安全卫士|关闭\s*360|关闭\s*Windows\s*Defender|关闭系统自带杀毒|添加(?:到)?白名单(?:后|再)?(?:运行|打开)|忽略安全警告继续运行|拦截请点允许)/i
  if (trojanUiRe.test(bodyProbe)) {
    block = true
    reasons.push('页面指导用户「关闭杀毒/加白名单/忽略安全警告」运行程序，这是木马分发页面的典型特征')
  }
  if (/解压密码\s*[:：]|压缩包密码\s*[:：]/.test(bodyProbe) && (finalRisk.isExecLink || /立即下载|下载地址|点击下载/.test(bodyProbe))) {
    reasons.push('下载页要求按「解压密码」解压后运行程序（常用于绕过安全软件静态查杀）')
    if (finalRisk.level !== 'ok') block = true
  }

  const raw = String(rawHtml || '')
  const hasPasswordInput = /<input\b[^>]*type=["']?password/i.test(raw)
  if (hasPasswordInput && !isOfficialHost(hostOf(url))) {
    const idOrBank = /(银行卡号|银行账号|身份证号|身份证信息|支付密码|取款密码|短信验证码|手机验证码)/g
    const hits = new Set(bodyProbe.match(idOrBank) || [])
    if (hits.size >= 2 && finalRisk.level !== 'ok') {
      block = true
      reasons.push('非官方网站出现密码输入框，同时索取银行卡/证件号/短信验证码（高度疑似钓鱼盗号页面）')
    }
  }

  const srcCat = domainSourceCategory(url).category
  const misinfo = assessMisinfoText(bodyProbe, {
    isTrustedSource: ['官方机构', '权威媒体', '学术/文献'].includes(srcCat),
    sourceCategory: srcCat,
  })
  const misinfoHigh = misinfo.level === 'high'
  const uniqReasons = [...new Set(reasons)].slice(0, 8)
  return {
    block,
    level: block ? 'high' : (finalRisk.level !== 'ok' || misinfoHigh ? 'warn' : 'ok'),
    malwareLevel: block ? 'high' : finalRisk.level,
    misinfoLevel: misinfo.level,
    urlRisk: finalRisk,
    misinfo,
    reasons: uniqReasons,
    summary: uniqReasons.length
      ? uniqReasons.join('；')
      : (misinfo.reasons.length ? `内容提示：${misinfo.reasons.join('；')}` : `正文安全扫描未发现木马下载诱导或高危钓鱼表单特征；信源属性：${domainSourceCategory(url).category}（信息真实性仍需自行判断与交叉核实）`),
  }
}

export function searchSafetySummary(results = []) {
  const list = Array.isArray(results) ? results : []
  const adCount = list.filter((r) => r.safety?.isAd || r.isAd).length
  const softAdCount = list.filter((r) => r.safety?.softAd).length
  const highMal = list.filter((r) => r.safety?.malwareLevel === 'high').length
  const warnMal = list.filter((r) => r.safety?.malwareLevel === 'warn').length
  const highMis = list.filter((r) => r.safety?.misinfoLevel === 'high').length
  const warnMis = list.filter((r) => r.safety?.misinfoLevel === 'warn').length
  return { adCount, softAdCount, highMal, warnMal, highMis, warnMis }
}
