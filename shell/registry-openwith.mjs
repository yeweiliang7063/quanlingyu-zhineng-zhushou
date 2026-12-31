import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'

const EXTS = ['.md', '.markdown', '.mdown', '.txt']

export function ensureOpenWithRegistration({ progId, description, friendlyName, exePath, iconPath }) {
  if (process.platform !== 'win32') return
  const exe = path.resolve(exePath)
  if (!exe || !existsSync(exe)) return
  const exeName = path.basename(exe)
  const icon = iconPath && existsSync(iconPath) ? `${path.resolve(iconPath)},0` : `${exe},0`
  const regExe = process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'reg.exe')
    : 'reg.exe'
  const errors = []
  const run = (args) => {
    try {
      const r = spawnSync(regExe, args, { windowsHide: true, encoding: 'utf8' })
      if (r.status !== 0) errors.push(`${args.slice(0, 3).join(' ')}：${(r.stderr || r.stdout || r.error || '').toString().trim().slice(0, 160)}`)
    } catch (e) { errors.push(String((e && e.message) || e)) }
  }
  const addDefault = (key, data) => {
    run(['add', key, '/ve', '/t', 'REG_SZ', '/d', data, '/f'])
  }
  const addValue = (key, name, data, type = 'REG_SZ') => {
    const args = ['add', key, '/v', name, '/t', type]
    if (data !== '') args.push('/d', data)
    args.push('/f')
    run(args)
  }

  const progKey = `HKCU\\Software\\Classes\\${progId}`
  addDefault(progKey, description)
  addDefault(`${progKey}\\DefaultIcon`, icon)
  addDefault(`${progKey}\\shell\\open\\command`, `"${exe}" --md-file="%1"`)

  const appKey = `HKCU\\Software\\Classes\\Applications\\${exeName}`
  addValue(appKey, 'FriendlyAppName', friendlyName)
  addDefault(`${appKey}\\DefaultIcon`, icon)
  addDefault(`${appKey}\\shell\\open\\command`, `"${exe}" --md-file="%1"`)

  for (const ext of EXTS) {
    addValue(`HKCU\\Software\\Classes\\${ext}\\OpenWithProgids`, progId, '', 'REG_NONE')
    addValue(`HKCU\\Software\\Classes\\${ext}\\OpenWithList`, exeName, '')
    addValue(`HKCU\\Software\\Classes\\Applications\\${exeName}\\SupportedTypes`, ext, '')
  }
  return errors
}