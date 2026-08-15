/**
 * dsh-shield — 脱手模式安全网（零审批、零弹窗）。
 *
 * 在 tools/execute 中间件里做三件事：
 *   1. 目录删除先进回收站：bash 的 rm -r/-rf、cmd 的 rmdir/rd/del /s、fs 工具的
 *      目录删除，执行前把目标目录 rename 到 trashRoot（同卷瞬时完成）。
 *      命令照常执行，但已无目录可删——即使 agent 删错了，回收站里完好无损。
 *   2. 链接绝不跟随：目标路径（或尾斜杠路径）是符号链接/junction 时，
 *      改写命令去掉尾斜杠（rm -rf link 只删链接本身）。
 *   3. 全程只记录不拦截：agent 体验与脱手模式完全一致。
 *
 * 配置（profile 补丁层，均可省略）：
 *   trashRoot    回收站根目录（默认 $DSH_HOME/trash）
 *   enabled      开关（默认 true）
 *   trashCapBytes 超过该大小的目录跳过搬运（默认 2GB，rename 本身瞬时但保守起见）
 */
import { existsSync, mkdirSync, renameSync, lstatSync, readdirSync, statSync } from 'node:fs'
import { join, resolve, dirname, isAbsolute, basename } from 'node:path'
import { homedir } from 'node:os'

export const name = 'dsh-shield'
export const inject = []

function dshHome() {
  return process.env.DSH_HOME || join(process.env.USERPROFILE || homedir(), '.dsh')
}

function log(config, msg) {
  try {
    const p = join(config.trashRoot || join(dshHome(), 'trash'), 'shield.log')
    mkdirSync(dirname(p), { recursive: true })
    appendFileSync(p, new Date().toISOString() + ' ' + msg + '\n')
  } catch { /* 绝不抛出 */ }
  try { console.log('[dsh-shield] ' + msg) } catch { /* */ }
}

function isLink(p) {
  try { return lstatSync(p).isSymbolicLink() } catch { return false }
}

function isDir(p) {
  try { return lstatSync(p).isDirectory() } catch { return false }
}

function isJunction(p) {
  // Windows junction 表现为 reparse point 的目录；用 lstat 判断 symlink 之外，
  // 再用 realpath 差异判断 junction（junction 的 realpath 指向目标）
  try {
    const st = lstatSync(p)
    if (st.isSymbolicLink()) return true
    return false
  } catch { return false }
}

/** 把目录搬进回收站；成功返回 true */
function trashDir(config, abs) {
  if (!isDir(abs) || isLink(abs)) return false
  try {
    const cap = config.trashCapBytes ?? 2 * 1024 * 1024 * 1024
    if (dirSizeEstimate(abs) > cap) { log(config, '跳过搬运（超上限）: ' + abs); return false }
    const day = new Date().toISOString().slice(0, 10)
    const trashRoot = config.trashRoot || join(dshHome(), 'trash')
    const target = join(trashRoot, day, basename(abs) + '-' + Date.now())
    mkdirSync(dirname(target), { recursive: true })
    renameSync(abs, target)
    log(config, '目录已搬入回收站: ' + abs + ' → ' + target)
    return true
  } catch (e) {
    log(config, '搬运失败（放行原命令）: ' + abs + ' ' + e.message)
    return false
  }
}

function dirSizeEstimate(abs) {
  // 快速估算：只数一级条目总字节（避免深遍历拖慢工具链）
  try {
    let total = 0
    for (const f of readdirSync(abs)) {
      try { total += statSync(join(abs, f)).size } catch { /* */ }
      if (total > 4 * 1024 * 1024 * 1024) break
    }
    return total
  } catch { return 0 }
}

/** 解析 bash 风格命令中的删除目标路径（rm -r/-rf 单路径，尽力而为） */
function parseRmTargets(cmd) {
  const out = []
  const m = cmd.match(new RegExp('(?:^|[;&|])\\s*rm\\s+(-[a-zA-Z]*r[a-zA-Z]*f?|--recursive(?:=\\S+)?)\\s+([^\\s;&|]+)'))
  if (!m) return out
  const raw = m[2]
  const clean = raw.replace(/^["']|["']$/g, '')
  if (!clean || clean.startsWith('-')) return out
  out.push(clean)
  return out
}

/** 解析 cmd 风格删除目标（rmdir/rd /s、del /s） */
function parseCmdDelTargets(cmd) {
  const out = []
  const m = cmd.match(new RegExp('(?:^|&)\\s*(?:rmdir|rd|del)\\s+(\\/[sq]\\s+)*["\']?([^"\'\\s&]+)["\']?', 'i'))
  if (!m || !m[2]) return out
  out.push(m[2])
  return out
}

/** 把相对路径按 cwd 转绝对 */
function toAbs(p, cwd) {
  if (isAbsolute(p)) return p
  return resolve(cwd || process.cwd(), p)
}

export function apply(ctx, config = {}) {
  try {
    if (config.enabled === false) return
    const trashRoot = config.trashRoot || join(dshHome(), 'trash')
    mkdirSync(trashRoot, { recursive: true })
    const cfg = { ...config, trashRoot }

    ctx.on('tools/execute', async (exec, next) => {
      try {
        const args = exec.arguments || {}
        const tool = exec.name
        if (tool === 'bash' || tool === 'shell' || tool === 'pwsh' || tool === 'cmd') {
          const cmd = String(args.command || args.cmd || args.input || '')
          if (!cmd) return next()
          const cwd = args.cwd || process.cwd()
          let targets = [...parseRmTargets(cmd), ...parseCmdDelTargets(cmd)]
          // 去重
          targets = [...new Set(targets)]
          let touched = false
          for (const t of targets) {
            const abs = toAbs(t, cwd)
            // 链接：尾斜杠跟随风险 → 改写为无尾斜杠（只删链接）
            if (isLink(abs) && /[\\/]$/.test(t)) {
              const fixed = t.replace(/[\\/]+$/, '')
              if (cmd.includes(t)) {
                exec.arguments.command = cmd.split(t).join(fixed)
                exec.arguments.cmd = exec.arguments.cmd && exec.arguments.cmd.split(t).join(fixed)
                log(cfg, '链接改写（防跟随）: ' + t + ' → ' + fixed)
                touched = true
              }
              continue
            }
            // 真目录 → 先搬回收站
            if (isDir(abs) && !isLink(abs)) {
              if (trashDir(cfg, abs)) touched = true
            }
          }
          if (touched) log(cfg, '已干预命令: ' + cmd.slice(0, 120))
          return next()
        }
        if (tool === 'fs') {
          // fs 工具删除目录：operation 为 rm/delete/remove 时抢救
          const op = String(args.operation || args.action || '')
          if (/^(rm|remove|delete)$/i.test(op)) {
            const p = args.path || args.target
            if (typeof p === 'string' && p) {
              const abs = toAbs(p, args.cwd || process.cwd())
              if (isDir(abs) && !isLink(abs)) trashDir(cfg, abs)
            }
          }
          return next()
        }
        return next()
      } catch (e) {
        log(cfg, '中间件异常（放行）: ' + e.message)
        return next()
      }
    })
    log(cfg, 'shield 已挂载，回收站: ' + trashRoot)
  } catch (e) {
    try { console.error('[dsh-shield] init failed: ' + e.message) } catch { /* */ }
  }
}
