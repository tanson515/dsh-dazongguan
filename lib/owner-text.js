// 大总管提示/旧会话线索共用的纯文本工具；不依赖任何文件系统或日志读取。
export function clipOwnerText(s, n) {
  const x = String(s ?? '').replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').trim()
  return x.length > n ? x.slice(0, n - 1) + '…' : x
}

export function redactOwnerSecrets(s) {
  return String(s || '')
    .replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|AIza[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/g, '[已隐藏凭据]')
    .replace(/((?:密码|密钥|私钥|令牌|验证码|password|passwd|passcode|secret|credential|token|api\s*key)\s*(?:是|为|is|[:：=])\s*)[^\s，。；;]{4,}/gi, '$1[已隐藏]')
}
