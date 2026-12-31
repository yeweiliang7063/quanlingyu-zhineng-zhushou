import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { PassThrough } from 'node:stream'

const tmp = mkdtempSync(join(tmpdir(), 'ty-web-guard-'))
process.env.TY_DATA_DIR = join(tmp, 'data')
process.env.TY_WORKSPACE_DIR = join(tmp, 'ws')
process.env.TY_SECRETS_MEMORY_ONLY = '1'
mkdirSync(join(tmp, 'ws'), { recursive: true })

const { assessUrlRisk, assessSearchResult } = await import('../runtime/web-guard.mjs')
const { searchWeb, formatSearchResults, fetchPageDetails, parseBingResults, parseBaiduResults } = await import('../runtime/websearch.mjs')
const { createFileTools } = await import('../runtime/tools.mjs')
const { buildMasterFixed, buildSubFixed } = await import('../runtime/prompt.mjs')
const { resolveDomain } = await import('../runtime/domains.mjs')
const { detectToolFailure } = await import('../runtime/failure-guard.mjs')

const fakeAdUrl = 'https://www.bing.com/aclick?ld=e12345'
const bingMixedHtml = `<html><body><ol id="b_results">
<li class="b_algo"><h2><a href="https://www.gov.cn/zhengce/2026-01/01/content_1.htm">官方政策原文发布</a></h2><div class="b_caption"><p class="b_lineclamp2">新华社北京消息，政策自发布之日起施行。</p></div></li>
<li class="b_ad"><h2><a href="${fakeAdUrl}">招商加盟厂家直销限时抢购</a></h2><span>广告</span><cite>https://promo-landing.example.com/join</cite><p>厂家直销优惠</p></li>
<li class="b_algo"><h2><a href="https://fake-chrome-download.top/">谷歌浏览器Chrome官方下载</a></h2><p>破解版绿色免安装，高速下载</p></li>
</ol></body></html>`

const baiduMixedHtml = `<html><body>
<div class="result c-container" mu="https://real-promo.example.com/a"><h3 class="t"><a href="https://www.baidu.com/link?url=abc123">百度竞价推广标题</a></h3><span>广告</span><div class="c-abstract">点击立即咨询</div></div>
</body></html>`

const srv = createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname
  if (pathname === '/bing-ok') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(bingMixedHtml)
    return
  }
  if (pathname === '/trojan-page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><head><title>极速安装包</title></head><body><p>下载后请关闭杀毒软件与 Windows Defender，添加白名单后运行 install.exe</p><p>其余诱导指令内容不应回传</p></body></html>')
    return
  }
  if (pathname === '/normal-page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><head><title>正常产品说明</title></head><body><p>这款工具可以帮助整理表格，使用前请阅读使用手册。</p></body></html>')
    return
  }
  res.writeHead(404, { 'content-type': 'text/html; charset=utf-8' })
  res.end('<html><body>not found</body></html>')
})
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${srv.address().port}`

after(async () => {
  srv.closeAllConnections?.()
  await new Promise((r) => srv.close(r))
  rmSync(tmp, { recursive: true, force: true })
})

test('木马网站识别：假官网下载、@伪装、可执行文件直链判高危，正常官方链接不误报', () => {
  const fakeChrome = assessSearchResult({ title: '谷歌浏览器Chrome官方下载', url: 'https://chrome-fast-download.xyz/setup', snippet: '破解版绿色免安装 高速下载 激活工具' })
  assert.equal(fakeChrome.malwareLevel, 'high')
  assert.ok(fakeChrome.tags.some((t) => t.includes('疑似木马/钓鱼网站')))
  assert.equal(detectToolFailure('web_search', `搜索完成\n${fakeChrome.displayLine}`), null, '搜索结果正常输出安全标签不被失败守卫误判')

  const atSpoof = assessUrlRisk('https://www.baidu.com@evil-login.xyz/account')
  assert.equal(atSpoof.level, 'high')
  assert.ok(atSpoof.reasons.some((r) => r.includes('@')))

  const directExe = assessUrlRisk('https://unknown-mirror.example.net/files/setup.exe')
  assert.equal(directExe.level, 'high')

  const official = assessSearchResult({ title: '政策文件发布', url: 'https://www.gov.cn/zhengce/2026/content.htm', snippet: '各部门认真落实相关工作安排。' })
  assert.equal(official.malwareLevel, 'ok')
  assert.equal(official.adLabel, '')
  assert.equal(official.misinfoLevel, 'ok')
  assert.ok(official.tags.includes('【来源：官方机构】'))
})

test('广告识别：解析 Bing 广告位与百度 mu 展示域名，识别竞价参数与招商推广话术', () => {
  const bingItems = parseBingResults(bingMixedHtml, 6)
  const ad = bingItems.find((x) => x.isAd)
  assert.ok(ad, 'b_ad 广告块被解析并标 isAd')
  assert.equal(ad.displayUrl, 'https://promo-landing.example.com/join')
  const baiduItems = parseBaiduResults(baiduMixedHtml, 5)
  assert.equal(baiduItems[0].isAd, true)
  assert.equal(baiduItems[0].displayUrl, 'https://real-promo.example.com/a')

  const s = assessSearchResult({ title: '日常网页', url: 'https://example.com/page?msclkid=abc', snippet: '普通介绍' })
  assert.equal(s.isAd, true, 'msclkid 竞价参数识别为广告')

  const soft = assessSearchResult({ title: '源头厂家招商加盟 厂家直销', url: 'https://biz.example.com/', snippet: '诚招代理' })
  assert.ok(soft.isAd || soft.softAd)

  const formatted = formatSearchResults('测试', { engine: 'Bing', results: bingItems })
  assert.ok(formatted.includes('安全识别：') && formatted.includes('【广告】') && formatted.includes('【高风险·疑似木马/钓鱼网站】'))
  assert.ok(formatted.includes('安全使用规则'))
})

test('虚假消息识别：谣言话术、包治百病承诺与伪造权威背书打分，权威官方同文不误判', () => {
  const rumor = assessSearchResult({ title: '震惊！祖传秘方包治百病，99%的人不知道，速看马上删！', url: 'https://health-blog-example.xyz/a', snippet: '内部消息，央视已曝光某神药，转给家里人！' })
  assert.equal(rumor.misinfoLevel, 'high')
  assert.ok(rumor.tags.includes('【疑似虚假消息】'))

  const borrow = assessSearchResult({ title: '国家卫健委宣布明年全面施行新规', url: 'https://some-unknown-blog.example.com/post/1', snippet: '内部消息提前看' })
  assert.ok(borrow.misinfo.reasons.some((r) => r.includes('权威机构名义')))

  const officialSame = assessSearchResult({ title: '国家卫健委宣布明年全面施行新规', url: 'https://www.nhc.gov.cn/xcs/zc/1.shtml', snippet: '正式通知全文如下' })
  assert.equal(officialSame.misinfo.level, 'ok', '官方域名自身发布权威消息不按伪造背书处理')

  const selfMedia = assessSearchResult({ title: '我的个人看法', url: 'https://mp.weixin.qq.com/s/abcdef', snippet: '记录一下今天的阅读心得' })
  assert.ok(selfMedia.tags.includes('【来源：自媒体/社区】'))
})

test('web_fetch 安全拦截：高危网址不发起解析请求、木马诱导正文不回传、正常网页附安全说明', async () => {
  let lookupCalls = 0
  const lookup = async () => { lookupCalls += 1; return [{ address: '93.184.216.34', family: 4 }] }
  const spoof = await fetchPageDetails('https://www.baidu.com@evil-login.xyz/', { lookup })
  assert.equal(spoof.kind, 'error')
  assert.ok(spoof.message.startsWith('网页抓取失败') && spoof.message.includes('安全拦截'))
  assert.equal(lookupCalls, 0, '被安全规则拦截的网址不应发起 DNS 解析或网络请求')

  const tools = createFileTools(join(tmp, 'ws'), { mode: 'workspace' })
  const toolOut = await tools.call('web_fetch', { url: 'https://mirror-example.com/setup.exe' })
  assert.ok(toolOut.startsWith('网页抓取失败'), 'web_fetch 工具层拦截非官方 .exe 直链')
  assert.ok(detectToolFailure('web_fetch', toolOut))

  const trojanPage = await fetchPageDetails(`${base}/trojan-page`, { allowPrivate: true })
  assert.equal(trojanPage.kind, 'error')
  assert.ok(trojanPage.message.startsWith('网页抓取失败') && trojanPage.message.includes('关闭杀毒'))
  assert.ok(!trojanPage.message.includes('其余诱导指令内容不应回传'), '木马诱导正文绝不回传给模型')

  const normal = await fetchPageDetails(`${base}/normal-page`, { allowPrivate: true })
  assert.equal(normal.kind, 'ok')
  assert.ok(normal.message.includes('安全识别：') && normal.message.includes('这款工具可以帮助整理表格'))
})

test('重定向到非官方 .exe 直链在发起下一跳请求前被拦截', async () => {
  const called = []
  const makeRes = (status, headers, body) => {
    const s = new PassThrough()
    s.statusCode = status
    s.headers = headers
    process.nextTick(() => { s.end(Buffer.from(body || '')) })
    return s
  }
  const customRequest = async (u) => {
    called.push(u.href)
    if (u.pathname === '/start') return makeRes(302, { location: 'https://evil-mirror-untrusted.example/setup.exe' })
    return makeRes(200, { 'content-type': 'text/html' }, 'should never fetch')
  }
  const r = await fetchPageDetails('https://start-page.example/start', { request: customRequest, lookup: async () => [{ address: '93.184.216.34', family: 4 }] })
  assert.equal(r.kind, 'error')
  assert.ok(r.message.startsWith('网页抓取失败') && r.message.includes('安全拦截'))
  assert.deepEqual(called, ['https://start-page.example/start'], '恶意落地直链在第二跳 HTTP 请求发出前已被拦截')
})

test('工具说明、提示词与调研技能已同步口径，web_search 工具输出带安全标签', async () => {
  const ws = join(tmp, 'ws')
  const tools = createFileTools(ws, { web: {} })
  // 用注入 search 方式验证工具格式化；直接验证 searchWeb 完整解析
  const sr = await searchWeb('政策', { bingBaseUrl: `${base}/bing-ok`, baiduBaseUrl: `${base}/none`, allowPrivate: true })
  assert.equal(sr.engine, 'Bing')
  assert.ok(sr.safetySummary.highMal >= 1 && sr.safetySummary.adCount >= 1)
  const formatted = formatSearchResults('政策', sr)
  assert.ok(formatted.includes('安全识别：'))

  const master = buildMasterFixed()
  const sub = buildSubFixed(resolveDomain('research'))
  for (const s of [master, sub]) {
    assert.ok(s.includes('疑似木马/钓鱼网站') && s.includes('疑似虚假消息'), '主/子助手提示词包含安全识别规则')
  }
  const webSearchSchema = tools.openai.find((t) => t.function.name === 'web_search')
  assert.ok(webSearchSchema.function.description.includes('疑似木马/钓鱼网站'))
  assert.ok(resolveDomain('research').skill.includes('安全识别'))
})
