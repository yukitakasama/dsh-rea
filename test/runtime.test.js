import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isSupportedNode, resolveReaLaunch } from '../src/runtime.js'

test('Node version policy matches REA 6.8+ ranges at boundaries', () => {
  for (const v of ['22.23.4','22.24.0','24.22.1','24.23.0','26.12.1','26.13.0','27.0.0','28.1.2']) assert.equal(isSupportedNode(v), true, v)
  for (const v of ['18.20.0','20.19.0','22.23.3','23.11.1','24.22.0','25.0.0','26.12.0']) assert.equal(isSupportedNode(v), false, v)
})

test('runtime prefers a local entry, otherwise resolves platform npx launch without spawning', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-launch-'))
  try {
    const entry = path.join(dir, 'agents', '6.9.0', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs')
    fs.mkdirSync(path.dirname(entry), { recursive: true }); fs.writeFileSync(entry, '')
    const env = { REA_MCP_HOME: dir }
    const local = resolveReaLaunch({ env, platform: 'win32', defaultNode: 'C:/node/node.exe', nodeVersion: '24.22.1' })
    assert.equal(local.how, 'local-install'); assert.equal(local.command, 'C:/node/node.exe'); assert.deepEqual(local.args, [entry, 'mcp'])
    const missing = resolveReaLaunch({ env: { REA_MCP_HOME: path.join(dir, 'none') }, platform: 'win32', defaultNode: 'C:/node/node.exe', nodeVersion: '24.22.1' })
    assert.equal(missing.how, 'npx'); assert.equal(missing.command, 'cmd.exe'); assert.deepEqual(missing.args, ['/d','/s','/c','npx','-y','rea-agents@6.9.0','mcp'])
    assert.equal(missing.env.REA_MCP_INPUT_SCHEMA_PROFILE, 'compact')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('old Node can fall back to an installed 6.7.0 agent when version is not pinned', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rea-fallback-'))
  try {
    const old = path.join(dir, 'agents', '6.7.0', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs')
    fs.mkdirSync(path.dirname(old), { recursive: true }); fs.writeFileSync(old, '')
    const launch = resolveReaLaunch({ env: { REA_MCP_HOME: dir }, platform: 'linux', defaultNode: '/node', nodeVersion: '24.21.0' })
    assert.equal(launch.how, 'local-install'); assert.equal(launch.version, '6.7.0'); assert.equal(launch.fallback, '6.9.0')
    const pinned = resolveReaLaunch({ env: { REA_MCP_HOME: dir, REA_MCP_VERSION: '6.7.0' }, platform: 'linux', defaultNode: '/node', nodeVersion: '24.21.0' })
    assert.equal(pinned.fallback, '')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
