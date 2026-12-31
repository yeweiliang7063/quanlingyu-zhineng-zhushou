import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const tmp = mkdtempSync(join(tmpdir(), 'ty-web-'))
const wsDir = join(tmp, 'ws')
process.env.TY_DATA_DIR = join(tmp, 'data')
process.env.TY_WORKSPACE_DIR = wsDir
mkdirSync(wsDir, { recursive: true })

const { searchWeb, formatSearchResults, fetchWebPage, fetchPageDetails, parseBingResults, parseBaiduResults } = await import('../runtime/websearch.mjs')
const { createFileTools } = await import('../runtime/tools.mjs')
const { buildMasterFixed, buildSubFixed } = await import('../runtime/prompt.mjs')
const { listDomains, resolveDomain } = await import('../runtime/domains.mjs')

const encodedTarget = Buffer.from('https://example.com/a?x=1&y=2').toString('base64url')
const bingHtml = `<html><body><ol id="b_results">
<li class="b_algo" data-id="1"><h2><a href="https://www.bing.com/ck/a?u=a1${encodedTarget}">测试<strong>结果</strong>一</a></h2><div class="b_caption"><p class="b_lineclamp2">摘要 &amp; 一</p></div></li>
<li class="b_algo" data-id="2"><h2><a href="https://example.org/b">结果二</a></h2><p>第二段摘要</p></li>
</ol></body></html>`
const baiduHtml = `<html><body><div class="result c-container"><h3 class="t"><a href="https://example.net/baidu-1">百度<b>结果</b></a></h3><div class="c-abstract">百度摘要内容</div></div></body></html>`
const pageHtml = `<!doctype html><html><head><title>示例 &amp; 标题</title><style>.x{color:red}</style><script>badScript()</script></head><body><h1>大标题</h1><p>第一段 &amp; 内容</p><p>第二段 &lt;标签&gt;</p></body></html>`

const srv = createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  if (u.pathname === '/bing') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(bingHtml)
  } else if (u.pathname === '/empty') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><body><ol id="b_results"></ol></body></html>')
  } else if (u.pathname === '/baidu') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(baiduHtml)
  } else if (u.pathname === '/page') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(pageHtml)
  } else if (u.pathname === '/bin') {
    res.writeHead(200, { 'content-type': 'application/pdf' })
    res.end('%PDF-1.4 fake')
  } else if (u.pathname === '/forbidden') {
    res.writeHead(403, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><body>Forbidden</body></html>')
  } else if (u.pathname === '/challenge') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end('<html><head><title>安全验证</title></head><body>请完成人机验证后继续访问</body></html>')
  } else if (u.pathname === '/slow') {
    setTimeout(() => { res.writeHead(200); res.end('late') }, 5000)
  } else {
    res.writeHead(404); res.end('not found')
  }
})
await new Promise((r) => srv.listen(0, '127.0.0.1', r))
const base = `http://127.0.0.1:${srv.address().port}`

test('网络搜索：Bing 解析与跳转解码、结果格式化、失败回落百度', async () => {
  const parsed = parseBingResults(bingHtml, 5)
  assert.equal(parsed.length, 2)
  assert.equal(parsed[0].url, 'https://example.com/a?x=1&y=2')
  assert.equal(parsed[0].title, '测试 结果 一')
  assert.equal(parsed[0].snippet, '摘要 & 一')
  assert.equal(parseBingResults(bingHtml, 1).length, 1)
  assert.equal(parseBaiduResults(baiduHtml, 5)[0].url, 'https://example.net/baidu-1')

  const r1 = await searchWeb('测试查询', { limit: 5, allowPrivate: true, bingBaseUrl: `${base}/bing`, baiduBaseUrl: `${base}/baidu` })
  assert.equal(r1.engine, 'Bing')
  assert.equal(r1.results.length, 2)
  const text = formatSearchResults('测试查询', r1)
  assert.ok(text.includes('引擎：Bing'))
  assert.ok(text.includes('1. 测试 结果 一'))
  assert.ok(text.includes('链接：https://example.com/a?x=1&y=2'))
  assert.ok(text.includes('摘要：摘要 & 一'))
  assert.ok(text.includes('web_fetch'))

  const r2 = await searchWeb('回落测试', { allowPrivate: true, bingBaseUrl: `${base}/empty`, baiduBaseUrl: `${base}/baidu` })
  assert.equal(r2.engine, '百度')
  assert.equal(r2.results[0].title, '百度 结果')
  assert.ok(formatSearchResults('回落测试', r2).includes('百度摘要内容'))

  const r3 = await searchWeb('失败测试', { allowPrivate: true, bingBaseUrl: `${base}/nope`, baiduBaseUrl: `${base}/nope` })
  assert.equal(r3.results.length, 0)
  assert.ok(r3.error.includes('Bing 失败'))
  assert.ok(formatSearchResults('失败测试', r3).includes('网络搜索失败'))
})

test('网页读取：提取标题正文、去脚本样式、非文本提示与超时失败', async () => {
  const page = await fetchWebPage(`${base}/page`, { maxChars: 2000, allowPrivate: true })
  assert.ok(page.includes('标题：示例 & 标题'))
  assert.ok(page.includes('第一段 & 内容'))
  assert.ok(page.includes('第二段 <标签>'))
  assert.ok(!page.includes('badScript'))
  assert.ok(!page.includes('color:red'))
  const clipped = await fetchWebPage(`${base}/page`, { maxChars: 1000, allowPrivate: true })
  assert.ok(clipped.includes('第一段 & 内容'))

  const pdf = await fetchWebPage(`${base}/bin`, { allowPrivate: true })
  assert.ok(pdf.includes('application/pdf'))
  assert.ok(pdf.includes('不是可读文本网页'))

  const bad = await fetchWebPage('ftp://example.com/a')
  assert.ok(bad.includes('只支持 http/https'))
  const fail = await fetchWebPage(`${base}/missing`, { allowPrivate: true })
  assert.ok(fail.includes('网页抓取失败'))
  const timeout = await fetchWebPage(`${base}/slow`, { timeoutMs: 3000, allowPrivate: true })
  assert.ok(timeout.includes('网页抓取失败'))

  const d403 = await fetchPageDetails(`${base}/forbidden`, { allowPrivate: true })
  assert.equal(d403.kind, 'blocked')
  assert.equal(d403.reason, 'HTTP 403')
  const dCh = await fetchPageDetails(`${base}/challenge`, { allowPrivate: true })
  assert.equal(dCh.kind, 'blocked')
  assert.ok(dCh.reason.includes('人机验证'))
  const dPrivate = await fetchPageDetails(`${base}/page`)
  assert.equal(dPrivate.kind, 'error')
  assert.ok(dPrivate.message.includes('内网'))

  // 工具层默认不自动开浏览器；仅显式注入 browserFallback 时才走外部回落
  const defaultTools = createFileTools(wsDir, {
    web: { fetchDetails: async () => ({ kind: 'blocked', reason: 'HTTP 403' }) },
  })
  const dfb = await defaultTools.call('web_fetch', { url: 'https://example.com/blocked' })
  assert.ok(dfb.includes('未自动打开浏览器'))
  // 这里注入浏览器回落替身，验证注入接口本身
  const rendered = []
  const blockedTools = createFileTools(wsDir, {
    web: {
      fetchDetails: async (url) => ({ kind: 'blocked', reason: url.includes('challenge') ? '页面提示人机验证' : 'HTTP 403' }),
      browserFallback: async (url, reason) => {
        rendered.push({ url, reason })
        return { text: `已自动打开浏览器并录屏：${url}（${reason}）`, images: ['data:image/jpeg;base64,AAAA'] }
      },
    },
  })
  const fb1 = await blockedTools.call('web_fetch', { url: `${base}/forbidden` })
  assert.equal(typeof fb1, 'object')
  assert.ok(fb1.text.includes('已自动打开浏览器并录屏'))
  assert.ok(fb1.text.includes('HTTP 403'))
  assert.deepEqual(fb1.images, ['data:image/jpeg;base64,AAAA'])
  const fb2 = await blockedTools.call('web_fetch', { url: `${base}/challenge` })
  assert.ok(fb2.text.includes('人机验证'))
  assert.equal(rendered.length, 2)
})

test('工具集成：主助手与子助手都有 web_search / web_fetch，工具可调用', async () => {
  const calls = []
  const tools = createFileTools(wsDir, {
    web: {
      search: async (q, o) => { calls.push({ fn: 'search', q, o }); return { engine: '测试引擎', results: [{ title: '标题', url: 'https://example.com', snippet: '摘要' }] } },
      fetch: async (u, o) => { calls.push({ fn: 'fetch', u, o }); return `URL：${u}\n正文：测试正文` },
    },
  })
  for (const name of ['web_search', 'web_fetch']) {
    assert.ok(tools.names.includes(name), `工具集应包含 ${name}`)
    assert.ok(tools.openai.some((t) => t.function.name === name), `schema 应包含 ${name}`)
  }
  const s = await tools.call('web_search', { query: '最新政策', limit: 3 })
  assert.ok(s.includes('引擎：测试引擎') && s.includes('最新政策'))
  assert.equal(calls[0].q, '最新政策')
  assert.equal(calls[0].o.limit, 3)
  const f = await tools.call('web_fetch', { url: 'https://example.com', maxChars: 5000 })
  assert.ok(f.includes('正文：测试正文'))
  assert.equal(calls[1].u, 'https://example.com')
  assert.equal((await tools.call('web_search', {})).includes('缺少 query'), true)
  assert.equal((await tools.call('web_fetch', {})).includes('缺少 url'), true)

  const master = buildMasterFixed()
  assert.ok(master.includes('web_search') && master.includes('web_fetch'), '主助手提示词应说明联网工具')
  for (const d of listDomains()) {
    const merged = buildSubFixed(resolveDomain(d.id))
    assert.ok(merged.includes('web_search') && merged.includes('web_fetch'), `子助手合并提示词应说明联网工具：${d.id}`)
  }
})

test.after(async () => {
  srv.closeAllConnections?.()
  await new Promise((r) => srv.close(r))
  rmSync(tmp, { recursive: true, force: true })
})