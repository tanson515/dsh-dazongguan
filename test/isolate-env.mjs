// 统一测试隔离：所有 test/*.mjs 第一行导入本模块，在加载任何业务模块前把 DSH/opencode/Hermes 用户目录指向本次临时目录。
// 只创建/清理 os.tmpdir 下自己 mkdtemp 的目录，绝不触碰真实用户数据。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dazongguan-test-env-'))
const home = path.join(root, 'home')
const local = path.join(root, 'appdata-local')
const roaming = path.join(root, 'appdata-roaming')
const dshHome = path.join(root, 'dsh-home')
for (const d of [home, local, roaming, dshHome]) fs.mkdirSync(d, { recursive: true })
process.env.DSH_HOME = dshHome
process.env.USERPROFILE = home
process.env.HOME = home
process.env.LOCALAPPDATA = local
process.env.APPDATA = roaming
process.env.DZG_OPENCODE_DB = path.join(root, 'no-opencode.db')
process.env.DZG_HERMES_DB = path.join(root, 'no-hermes.db')
process.env.DZG_WORKBUDDY_DB = path.join(root, 'no-workbuddy.db')
process.env.DZG_WORKBUDDY_PROJECTS = path.join(root, 'no-workbuddy-projects')

process.on('exit', () => {
  try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* ignore */ }
})
