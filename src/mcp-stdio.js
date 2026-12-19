/** Minimal MCP stdio client: JSON-RPC 2.0 over a directly owned child process. */
import { StringDecoder } from 'node:string_decoder'
import { appendLog, killProcessTree, resolveReaLaunch, spawnRea } from './runtime.js'

export class McpRpcError extends Error {
  constructor(message, code, data) { super(message); this.name = 'McpRpcError'; this.code = code; this.data = data }
}
function abortedError(signal) { const e = new Error('REA call aborted'); e.name = 'AbortError'; e.cause = signal.reason; return e }

export class ReaMcpClient {
  constructor(options = {}) {
    this.options = options; this.child = null; this.connecting = null; this.initialized = false; this.closed = false; this.closing = false
    this.nextId = 1; this.pending = new Map(); this.decoder = new StringDecoder('utf8'); this.stdoutBuffer = ''; this.stderrTail = ''
    this.callTimeoutMs = options.callTimeoutMs ?? 1_200_000; this.controlTimeoutMs = options.controlTimeoutMs ?? 120_000
    this.protocolVersion = null; this.serverInfo = null; this.catalogDirty = true; this.onCatalogDirty = null
    this.log = options.log ?? ((m) => appendLog(m, options.env ?? process.env))
  }
  setCatalogDirtyHandler(fn) { this.onCatalogDirty = fn }
  get running() { return !!this.child && this.child.exitCode === null && !this.closing }

  async ensureReady() {
    if (this.closed || this.closing) throw new Error('REA lazy client has been closed')
    if (this.running && this.initialized) return
    if (!this.connecting) this.connecting = this._start().finally(() => { this.connecting = null })
    return this.connecting
  }
  async _start() {
    const launch = resolveReaLaunch(this.options)
    const child = spawnRea(launch, this.log)
    this.child = child; this.initialized = false; this.decoder = new StringDecoder('utf8'); this.stdoutBuffer = ''; this.stderrTail = ''
    child.stdout.on('data', (chunk) => this._onStdout(child, chunk))
    child.stderr.on('data', (chunk) => { this.stderrTail = (this.stderrTail + chunk.toString('utf8')).slice(-16384) })
    child.stdin.on('error', () => {})
    child.on('error', (error) => this._handleGone(child, new Error(`REA server failed to start: ${error.message}`)))
    child.on('exit', (code, signal) => this._handleGone(child, new Error(`REA server exited (${signal ?? ('code ' + code)})${this.stderrTail ? ': ' + this.stderrTail.trim().slice(-1500) : ''}`)))
    try {
      const init = await this._request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'dsh-rea-lazy', version: '1.7.0' } }, { timeoutMs: this.controlTimeoutMs })
      if (!init || typeof init !== 'object') throw new Error('REA returned an invalid initialize result')
      if (this.closed || this.closing || this.child !== child) throw new Error('REA client closed during initialize')
      this.protocolVersion = init.protocolVersion ?? null; this.serverInfo = init.serverInfo ?? null
      this._notify('notifications/initialized', {}); this.initialized = true; this.catalogDirty = true
      this.log('initialized ' + (this.serverInfo?.name ?? 'REA') + ' ' + (this.serverInfo?.version ?? '') + ' protocol=' + (this.protocolVersion ?? '?'))
    } catch (error) {
      if (this.child === child) { this.initialized = false; killProcessTree(child); this.child = null }
      throw error
    }
  }
  _handleGone(child, error) {
    if (this.child !== child) return
    this.child = null; this.initialized = false; this.catalogDirty = true
    for (const [id, p] of this.pending) { this.pending.delete(id); clearTimeout(p.timer); p.cleanup?.(); p.reject(error) }
    if (!this.closing && !this.closed) this.log('connection lost: ' + error.message.slice(0, 300))
    this.onCatalogDirty?.()
  }
  _notify(method, params) { if (!this.child || !this.child.stdin.writable) return; this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n') }
  _protocolError(response) { const e = new McpRpcError(String(response.error?.message ?? 'REA RPC error'), response.error?.code, response.error?.data); return e }
  _request(method, params, options = {}) {
    return new Promise((resolve, reject) => {
      const child = this.child
      if (!child || !child.stdin.writable) { reject(new Error('REA connection is not available')); return }
      const signal = options.signal
      if (signal?.aborted) { reject(abortedError(signal)); return }
      const id = this.nextId++
      const timeoutMs = options.timeoutMs ?? this.callTimeoutMs
      const p = { resolve, reject, cleanup: null, timer: null }
      const finish = (fn, value) => { const cur = this.pending.get(id); if (!cur) return; this.pending.delete(id); clearTimeout(cur.timer); cur.cleanup?.(); fn(value) }
      const cancel = () => { try { this._notify('notifications/cancelled', { requestId: id, reason: 'cancelled by DSH' }) } catch {} }
      p.cleanup = () => { signal?.removeEventListener('abort', onAbort) }
      p.timer = setTimeout(() => { this.pending.delete(id); signal?.removeEventListener('abort', onAbort); cancel(); reject(new Error(`REA ${method} timed out after ${timeoutMs} ms`)) }, timeoutMs); p.timer.unref?.()
      const onAbort = () => { if (this.pending.delete(id)) { clearTimeout(p.timer); signal.removeEventListener('abort', onAbort); cancel(); reject(abortedError(signal)) } }
      signal?.addEventListener('abort', onAbort, { once: true })
      this.pending.set(id, p)
      try { child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, ...(params === undefined ? {} : { params }) }) + '\n') }
      catch (error) { finish(reject, error) }
    })
  }
  _onStdout(child, chunk) {
    if (this.child !== child) return
    this.stdoutBuffer += this.decoder.write(chunk)
    const lines = this.stdoutBuffer.split('\n'); this.stdoutBuffer = lines.pop() ?? ''
    for (const line of lines) this._onLine(line)
  }
  _onLine(line) {
    const trimmed = line.trim(); if (!trimmed) return
    let msg; try { msg = JSON.parse(trimmed) } catch { this.log('ignored non-JSON stdout: ' + trimmed.slice(0, 200)); return }
    if (!msg || typeof msg !== 'object') return
    if (msg.method) {
      if (msg.id !== undefined && msg.id !== null) {
        let reply
        if (msg.method === 'ping') reply = { jsonrpc: '2.0', id: msg.id, result: {} }
        else if (msg.method === 'roots/list') reply = { jsonrpc: '2.0', id: msg.id, result: { roots: [] } }
        else reply = { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not supported by DSH REA lazy client: ' + msg.method } }
        try { this.child?.stdin.write(JSON.stringify(reply) + '\n') } catch {}
      }
      if (msg.method === 'notifications/tools/list_changed') { this.catalogDirty = true; this.onCatalogDirty?.() }
      return
    }
    if (msg.id === undefined) return
    const p = this.pending.get(msg.id); if (!p) return
    this.pending.delete(msg.id); clearTimeout(p.timer); p.cleanup?.()
    if (msg.error) p.reject(this._protocolError(msg)); else p.resolve(msg.result)
  }
  async listTools() {
    await this.ensureReady()
    if (this.closed || this.closing) throw new Error('REA lazy client has been closed')
    const tools = []; const seen = new Set(); let cursor
    for (let page = 0; page < 200; page++) {
      const result = await this._request('tools/list', cursor ? { cursor } : {}, { timeoutMs: this.controlTimeoutMs })
      if (!result || !Array.isArray(result.tools)) throw new Error('REA tools/list returned no tools array')
      tools.push(...result.tools)
      if (!result.nextCursor) { cursor = undefined; break }
      if (seen.has(result.nextCursor)) throw new Error('REA tools/list repeated a pagination cursor')
      seen.add(result.nextCursor); cursor = result.nextCursor
    }
    if (cursor) throw new Error('REA tools/list exceeded 200 pages')
    this.catalogDirty = false
    return tools
  }
  async callTool(name, args, options = {}) {
    await this.ensureReady()
    if (this.closed || this.closing) throw new Error('REA lazy client has been closed')
    return this._request('tools/call', { name, arguments: args ?? {} }, { signal: options.signal, timeoutMs: options.timeoutMs ?? this.callTimeoutMs })
  }
  close() {
    if (this.closed) return
    this.closed = true; this.closing = true; this.initialized = false
    const child = this.child; this.child = null
    const err = new Error('REA lazy client closed')
    for (const [id, p] of this.pending) { this.pending.delete(id); clearTimeout(p.timer); p.cleanup?.(); p.reject(err) }
    if (child) killProcessTree(child)
    try { child?.stdin.end() } catch {}
  }
}