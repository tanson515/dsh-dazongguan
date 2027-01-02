// 大总管已接入来源（DSH/opencode/Hermes）的本地路径解析；新 agent 不再新增本地读取器，首次接入走通用自检提示词。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'

export const MIGRATED_HERMES_DB = 'D:/hermes/state.db'

// Hermes 迁移后的真实路径优先于旧 %LOCALAPPDATA% 默认；显式参数与环境变量仍可覆盖，旧位置兼容保留。
export function resolveHermesDbPath({ dbPath, env = process.env, home = os.homedir(), migratedDbPath } = {}) {
  if (dbPath) return String(dbPath)
  if (env && env.DZG_HERMES_DB) return String(env.DZG_HERMES_DB)
  const migrated = migratedDbPath || MIGRATED_HERMES_DB
  try { if (fs.existsSync(migrated)) return migrated } catch { /* fall through */ }
  const legacy = path.join((env && env.LOCALAPPDATA) || path.join(home, 'AppData', 'Local'), 'hermes', 'state.db')
  try { if (fs.existsSync(legacy)) return legacy } catch { /* fall through */ }
  return migrated
}

// Hermes 的 SOUL.md 与 state.db 同目录；库路径迁移/环境变量覆盖后身份读取同步生效。
export function resolveHermesSoulPath(opts = {}) {
  return path.join(path.dirname(resolveHermesDbPath(opts)), 'SOUL.md')
}
