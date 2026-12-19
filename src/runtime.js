/** Locate the REA MCP runtime. The selection rules are ported from dsh-rea 1.6.1's launcher. */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'

export function isSupportedNode(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version || '')
  if (!m) return false
  const a = +m[1], b = +m[2], c = +m[3]
  return (a === 22 && (b > 23 || (b === 23 && c >= 4))) || (a === 24 && (b > 22 || (b === 22 && c >= 1))) || (a > 26) || (a === 26 && (b > 12 || (b === 12 && c >= 1)))
}
function needsNewAgent(version) { const m = /^(\d+)\.(\d+)/.exec(version || ''); return m ? (+m[1] > 6 || (+m[1] === 6 && +m[2] >= 8)) : false }
function isFile(p) { try { return fs.statSync(p).isFile() } catch { return false } }
export const DEFAULT_REA_VERSION = '6.9.0'

export function reaHome(env = process.env) { return env.REA_MCP_HOME || path.join(os.homedir(), '.rea', 'dsh') }
export function appendLog(message, env = process.env) {
  try {
    const home = reaHome(env); fs.mkdirSync(home, { recursive: true })
    const file = path.join(home, 'launcher.log')
    try { if (fs.statSync(file).size > 65536) fs.truncateSync(file, 0) } catch {}
    fs.appendFileSync(file, new Date().toISOString() + ' ' + message + '\n')
  } catch {}
}

export function resolveReaLaunch(options = {}) {
  const env = options.env ?? process.env, platform = options.platform ?? process.platform
  const defaultNode = options.defaultNode ?? process.execPath, nodeVersion = options.nodeVersion ?? process.versions.node
  const home = reaHome(env), win = platform === 'win32'
  let nodeExe = defaultNode, nodeVer = nodeVersion, nodeHow = 'runtime', nodeOk = isSupportedNode(nodeVer)
  const provisioned = path.join(home, 'node', win ? 'node.exe' : path.join('bin', 'node'))
  if (env.REA_MCP_NODE && isFile(env.REA_MCP_NODE)) { nodeExe = env.REA_MCP_NODE; nodeHow = 'env'; nodeVer = '?'; nodeOk = true }
  else if (isFile(provisioned)) {
    nodeExe = provisioned; nodeHow = 'provisioned'
    try { nodeVer = fs.readFileSync(path.join(home, 'node', 'version.txt'), 'utf8').trim().replace(/^v/, ''); nodeOk = isSupportedNode(nodeVer) } catch { nodeVer = '?'; nodeOk = true }
  }
  let version = env.REA_MCP_VERSION || DEFAULT_REA_VERSION, fallback = ''
  if (!env.REA_MCP_ENTRY && !env.REA_MCP_VERSION && needsNewAgent(version) && nodeOk === false && isFile(path.join(home, 'agents', '6.7.0', 'node_modules', 'rea-agents', 'scripts', 'rea.mjs'))) { fallback = version; version = '6.7.0' }
  const entry = env.REA_MCP_ENTRY || path.join(home, 'agents', version, 'node_modules', 'rea-agents', 'scripts', 'rea.mjs')
  let command, args, how
  if (isFile(entry)) { command = nodeExe; args = [entry, 'mcp']; how = 'local-install' }
  else if (win) { command = env.ComSpec || 'cmd.exe'; args = ['/d', '/s', '/c', 'npx', '-y', 'rea-agents@' + version, 'mcp']; how = 'npx' }
  else { command = 'npx'; args = ['-y', 'rea-agents@' + version, 'mcp']; how = 'npx' }
  const childEnv = { ...env, ELECTRON_RUN_AS_NODE: '1', REA_MCP_INPUT_SCHEMA_PROFILE: 'compact' }
  return { command, args, env: childEnv, how, version, fallback, nodeExe, nodeVer, nodeHow, nodeOk }
}

/** Start the resolved REA command with piped JSON-RPC streams. */
export function spawnRea(launch, log = () => {}) {
  appendLog('launch ' + launch.how + ' ver=' + launch.version + ' node=' + launch.nodeHow + '(' + launch.nodeVer + ') cmd=' + launch.command + ' args=' + JSON.stringify(launch.args) + (launch.fallback ? ' fallback-from=' + launch.fallback + '-node-too-old' : ''), launch.env)
  log('using ' + launch.how + ' rea-agents@' + launch.version + ' via ' + launch.command)
  return spawn(launch.command, launch.args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32', env: launch.env })
}

/** Kill the server and the shell/npx children it may have created. */
export function killProcessTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return
  if (process.platform === 'win32') {
    try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }) } catch {}
  } else {
    try { process.kill(-child.pid, 'SIGTERM') } catch { try { child.kill('SIGTERM') } catch {} }
    const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGKILL') } catch {} }, 1200); timer.unref?.()
  }
}