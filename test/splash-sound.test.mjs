import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const read = (rel) => readFileSync(join(root, rel), 'utf8')

test('启动页带龙吟音效且桌面壳允许自动播放', () => {
  const splash = read('shell/splash.html')
  const desktopSplash = read('desktop/resources/app/splash.html')
  const main = read('shell/main.mjs')
  const desktopMain = read('desktop/resources/app/main.mjs')
  assert.equal(desktopSplash, splash, '桌面壳启动页必须与 shell/splash.html 同步')
  assert.equal(desktopMain, main, '桌面壳 main.mjs 必须与 shell/main.mjs 同步')
  assert.match(splash, /<audio id="dragonRoar"[^>]+dragon-roar\.wav/)
  assert.match(splash, /\.play\(\)/)
  assert.match(main, /appendSwitch\('autoplay-policy',\s*'no-user-gesture-required'\)/)
  assert.ok(existsSync(join(root, 'web', 'dragon-roar.wav')), '龙吟音频文件应随包放在 web/')
  assert.ok(readFileSync(join(root, 'web', 'dragon-roar.wav')).subarray(0, 4).toString('ascii') === 'RIFF')
})
