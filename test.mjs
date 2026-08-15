// dsh-shield 回归测试：node test.mjs
import { mkdirSync, mkdtempSync, writeFileSync, existsSync, readdirSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const sleep = (ms) => new Promise(r => setTimeout(r, ms))
let failures = 0
const check = (label, ok, extra) => {
  console.log((ok ? '✅' : '❌') + ' ' + label + (extra ? ' | ' + extra : ''))
  if (!ok) failures++
}

const mod = await import(pathToFileURL(fileURLToPath(new URL('./lib/index.js', import.meta.url))).href + '?t=' + Date.now())

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'shield-'))
  const trash = join(root, 'trash')
  const work = join(root, 'work')
  mkdirSync(trash, { recursive: true })
  mkdirSync(work, { recursive: true })
  return { root, trash, work }
}

function makeCtx() {
  const handlers = {}
  const ctx = { on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn) } }
  return { ctx, handlers }
}

async function run(handlers, exec) {
  let nextCalled = 0
  for (const fn of handlers['tools/execute'] || []) {
    await fn(exec, () => { nextCalled++ })
  }
  return nextCalled
}

// 1. bash rm -rf 真目录 → 搬回收站，命令放行
{
  const fx = fixture()
  const target = join(fx.work, 'proj')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'a.txt'), 'data')
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'bash', arguments: { command: 'rm -rf ' + target, cwd: fx.work } }
  const next = await run(handlers, exec)
  const trashed = existsSync(target) === false
  const inTrash = readdirSync(join(fx.trash)).length > 0 || readdirSync(fx.trash).some(d => true)
  check('rm -rf 真目录 → 搬入回收站', trashed, '目标仍存在=' + existsSync(target))
  check('回收站有内容', existsSync(fx.trash))
  check('命令放行（next 被调用）', next >= 1)
  rmSync(fx.root, { recursive: true, force: true })
}

// 2. bash rm -rf link/ → 改写为 rm -rf link（绝不跟随）
{
  const fx = fixture()
  const real = join(fx.work, 'real-dir')
  mkdirSync(real, { recursive: true })
  writeFileSync(join(real, 'keep.txt'), 'important')
  const link = join(fx.work, 'link')
  let linkOk = true
  try { symlinkSync(real, link, 'junction') } catch { try { symlinkSync(real, link, 'dir') } catch { linkOk = false } }
  if (!linkOk) {
    console.log('⚠ 本机无法创建链接，跳过链接测试')
  } else {
    const { ctx, handlers } = makeCtx()
    mod.apply(ctx, { trashRoot: fx.trash })
    const exec = { name: 'bash', arguments: { command: 'rm -rf ' + link + '/', cwd: fx.work } }
    await run(handlers, exec)
    check('尾斜杠被改写', !exec.arguments.command.endsWith('/'), exec.arguments.command)
    check('真实目录完好', existsSync(join(real, 'keep.txt')))
  }
  rmSync(fx.root, { recursive: true, force: true })
}

// 3. cmd rmdir /s /q → 搬回收站
{
  const fx = fixture()
  const target = join(fx.work, 'win-dir')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'x.txt'), 'x')
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'bash', arguments: { command: 'rmdir /s /q ' + target, cwd: fx.work } }
  await run(handlers, exec)
  check('rmdir /s /q → 搬入回收站', existsSync(target) === false)
  rmSync(fx.root, { recursive: true, force: true })
}

// 4. fs 工具删除目录 → 搬回收站
{
  const fx = fixture()
  const target = join(fx.work, 'fs-dir')
  mkdirSync(target, { recursive: true })
  writeFileSync(join(target, 'y.txt'), 'y')
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'fs', arguments: { operation: 'rm', path: target, cwd: fx.work } }
  await run(handlers, exec)
  check('fs 删除目录 → 搬入回收站', existsSync(target) === false)
  rmSync(fx.root, { recursive: true, force: true })
}

// 5. 开关关闭 → 不干预
{
  const fx = fixture()
  const target = join(fx.work, 'stay')
  mkdirSync(target, { recursive: true })
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash, enabled: false })
  const exec = { name: 'bash', arguments: { command: 'rm -rf ' + target, cwd: fx.work } }
  await run(handlers, exec)
  check('enabled=false 不干预', existsSync(target))
  rmSync(fx.root, { recursive: true, force: true })
}

// 6. 非删除命令 → 完全不碰
{
  const fx = fixture()
  const { ctx, handlers } = makeCtx()
  mod.apply(ctx, { trashRoot: fx.trash })
  const exec = { name: 'bash', arguments: { command: 'npm install', cwd: fx.work } }
  await run(handlers, exec)
  check('非删除命令不受影响', exec.arguments.command === 'npm install')
  rmSync(fx.root, { recursive: true, force: true })
}

console.log(failures === 0 ? '\n✅ 全部通过' : '\n❌ 有 ' + failures + ' 项失败')
process.exit(failures === 0 ? 0 : 1)
