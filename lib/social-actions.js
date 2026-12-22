// Social platform actions (M7): bilibili like, weibo post. They use the user's
// own logged-in cookie (stored in DSH credentials, never in settings.json).
// These are best-effort adapters; the platform may change its private web API.

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

function cookieValue(cookie, name) {
  const m = String(cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`))
  return m ? m[1] : ''
}

export async function likeBilibili(url, cookie, fetchImpl = fetch) {
  const m = String(url || '').match(/BV[0-9A-Za-z]{10}/)
  if (!m) return { ok: false, error: '链接里没有 BV 号' }
  if (!cookie) return { ok: false, error: '未配置 B站 Cookie' }
  const bvid = m[0]
  const csrf = cookieValue(cookie, 'bili_jct')
  const headers = { 'user-agent': UA, referer: `https://www.bilibili.com/video/${bvid}/`, cookie }
  const info = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`, { headers, signal: AbortSignal.timeout(15000) })
  const j = await info.json()
  if (j.code !== 0 || !j.data?.aid) return { ok: false, error: `获取视频信息失败：${j.message || j.code}` }
  const body = new URLSearchParams({ aid: String(j.data.aid), like: '1', csrf })
  const res = await fetchImpl('https://api.bilibili.com/x/web-interface/archive/like', { method: 'POST', headers: { ...headers, 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString(), signal: AbortSignal.timeout(15000) })
  const r = await res.json()
  if (r.code !== 0) return { ok: false, error: `B站点赞失败：${r.message || r.code}` }
  return { ok: true, detail: `bilibili-like:${bvid}` }
}

export async function postWeibo(text, cookie, fetchImpl = fetch) {
  if (!cookie) return { ok: false, error: '未配置微博 Cookie' }
  const t = String(text || '').trim()
  if (!t) return { ok: false, error: '发帖内容为空' }
  const xsrf = cookieValue(cookie, 'XSRF-TOKEN')
  const body = new URLSearchParams({ content: t })
  const res = await fetchImpl('https://weibo.com/ajax/statuses/update', { method: 'POST', headers: { 'user-agent': UA, referer: 'https://weibo.com/', cookie, 'x-xsrf-token': xsrf, 'content-type': 'application/x-www-form-urlencoded' }, body: body.toString(), signal: AbortSignal.timeout(15000) })
  const j = await res.json().catch(() => ({}))
  if (j.ok !== 1 && j.code !== 0) return { ok: false, error: `微博发帖失败：${j.msg || j.message || res.status}` }
  return { ok: true, detail: 'weibo-post:' + (j.data?.idstr || j.idstr || 'ok') }
}
