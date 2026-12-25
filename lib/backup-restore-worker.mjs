// 独立还原助手：第一层进程只负责脱离 DSH 进程树并拉起第二层；第二层才停止 DSH、备份、还原和重启。
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { runRestoreWorkerProcess } from './backup.js'

const jobPath = process.argv[2]
if (!jobPath) process.exit(2)

if (process.env.DAZONGGUAN_RESTORE_CHILD !== '1') {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), jobPath], {
    detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, DAZONGGUAN_RESTORE_CHILD: '1', ELECTRON_RUN_AS_NODE: '1' },
  })
  if (!child.pid) process.exitCode = 1
  child.unref()
} else {
  try {
    await runRestoreWorkerProcess(jobPath)
  } catch {
    process.exitCode = 1
  }
}
