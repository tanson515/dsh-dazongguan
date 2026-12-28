// DSH 0.3 / 0.4 工作区兼容层（workspace v2 → v3）：
// 0.4 移除了 Workspace.path，目录改由工作区默认环境提供（registry.environments.mainDirectory(ws.defaultEnvironmentId)）；
// 0.3 仍用 ws.path。这里集中适配，业务代码只读兼容函数，避免两代宿主各自散落分支。

// 取工作区的主目录：0.4 优先走默认环境；不可用（0.3、旧夹具、环境缺失抛错）时回退 ws.path。
export function workspacePathOf(registry, ws) {
  if (!ws || typeof ws !== 'object') return ''
  try {
    const envId = ws.defaultEnvironmentId
    const store = registry && registry.environments
    if (envId && store && typeof store.mainDirectory === 'function') {
      const p = store.mainDirectory(envId)
      if (typeof p === 'string' && p) return p
    }
  } catch { /* fall through to 0.3 Workspace.path */ }
  return typeof ws.path === 'string' ? ws.path : ''
}

export function normalizeWorkspacePath(p) {
  return String(p || '').replace(/[\\/]+$/, '').toLowerCase()
}

// 按目录找工作区：0.4 优先用 registry.resolveByPath（realpath 规范化，能复用同主目录已有工作区）；
// 0.3 或无 resolveByPath 的宿主回退 list() + 路径比较（保留旧行为）。
export async function resolveWorkspaceByPath(registry, dir) {
  if (!registry || !dir) return null
  if (typeof registry.resolveByPath === 'function') {
    try {
      const hit = await registry.resolveByPath(dir)
      if (hit && typeof hit === 'object') return hit
    } catch { /* 0.4 对不存在/非目录路径会抛错；后面回退 list 兼容旧夹具 */ }
  }
  try {
    const want = normalizeWorkspacePath(dir)
    if (!want) return null
    const list = typeof registry.list === 'function' ? registry.list() : []
    return (list || []).find((w) => normalizeWorkspacePath(workspacePathOf(registry, w)) === want) || null
  } catch { return null }
}

// 0.4 attachSession 对已被其它 workspace 记账的会话抛 WorkspaceSessionOwnedError（code: WORKSPACE_SESSION_OWNED）。
export function isWorkspaceSessionOwnedError(e) {
  return !!e && (e.code === 'WORKSPACE_SESSION_OWNED' || e.name === 'WorkspaceSessionOwnedError')
}
