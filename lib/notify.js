// Windows toast notification helper (used by A3 when no webhook is configured).
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

function esc(s) {
  // &#39; 在 XML 中安全；转义后放进 ps1 单引号字符串也不会断句或注入
  return String(s || '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').slice(0, 200)
}

export function notifyWindows(title, body) {
  return new Promise((resolve) => {
    if (process.platform !== 'win32') return resolve({ ok: false, error: 'not windows' })
    try {
      const ps1 = path.join(os.tmpdir(), 'dazongguan-toast-' + process.pid + '-' + Date.now() + '-' + Math.floor(Math.random() * 1e6) + '.ps1')
      const script = [
        '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
        '[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null',
        `$template = '<toast><visual><binding template="ToastText02"><text id="1">${esc(title)}</text><text id="2">${esc(body)}</text></binding></visual></toast>'`,
        '$xml = New-Object Windows.Data.Xml.Dom.XmlDocument',
        '$xml.LoadXml($template)',
        '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
        '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier("dsh-dazongguan").Show($toast)',
      ].join('\n')
      fs.writeFileSync(ps1, '\ufeff' + script, 'utf8')
      execFile('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', ps1], { windowsHide: true, timeout: 15000 }, (err) => {
        try { fs.unlinkSync(ps1) } catch { /* ignore */ }
        resolve(err ? { ok: false, error: String(err.message || err).slice(0, 160) } : { ok: true, detail: 'windows-toast' })
      })
    } catch (e) {
      resolve({ ok: false, error: String(e?.message || e) })
    }
  })
}
