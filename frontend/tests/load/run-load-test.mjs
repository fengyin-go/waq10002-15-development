#!/usr/bin/env node
/**
 * 负载测试编排：构建生产包 → 起 vite preview → 跑 CDP 负载测试 → 收尾。
 * 浏览器可执行文件用 CHROMIUM_BIN 指定（需要支持 Emulation.setCPUThrottlingRate）。
 */
import { spawn, spawnSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const frontendRoot = join(here, '..', '..')
const port = process.env.LOAD_PORT || '4173'
const baseUrl = `http://127.0.0.1:${port}`
const outDir = mkdtempSync(join(tmpdir(), 'patrol-dist-'))

function run(cmd, args) {
  const result = spawnSync(cmd, args, { cwd: frontendRoot, stdio: 'inherit' })
  if (result.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} 退出码 ${result.status}`)
  }
}

let preview
try {
  run('npx', ['vite', 'build', '--outDir', outDir, '--emptyOutDir'])
  preview = spawn('npx', ['vite', 'preview', '--outDir', outDir, '--port', port, '--host', '127.0.0.1'], {
    cwd: frontendRoot,
    stdio: 'ignore',
  })

  // 等 preview 就绪
  const deadline = Date.now() + 20000
  let ready = false
  while (Date.now() < deadline) {
    try {
      const res = await fetch(baseUrl)
      if (res.ok) { ready = true; break }
    } catch { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 200))
  }
  if (!ready) throw new Error('vite preview 未能在超时内就绪')

  const exitCode = await new Promise((resolve) => {
    const test = spawn('node', [join(here, 'load-test.mjs'), baseUrl], {
      cwd: frontendRoot,
      stdio: 'inherit',
      env: process.env,
    })
    test.on('exit', (code) => resolve(code ?? 1))
  })
  process.exitCode = exitCode
} finally {
  if (preview) preview.kill('SIGTERM')
}
