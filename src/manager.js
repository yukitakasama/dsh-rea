/** Per-agent on-demand REA tool registry. This module is independent of DSH imports. */
import { describeTool, renderMcpResult } from './schema.js'

export const META_TOOL_NAME = 'rea_tools'
const ACTIONS = ['search', 'load', 'unload', 'loaded']
const MAX_BATCH = 20
const META_DESCRIPTION = 'REA (Reverse Engineer Anything) is an optional reverse-engineering toolkit. Its specialized tools are NOT in your tool list until you load them for this agent. Actions: search with keywords to find relevant tools; load with exact raw names to add them (they become callable on your next step as mcp__rea__<name>); unload to remove tools and save context; loaded to list only this agent\'s loaded tools. Unrelated tasks need no REA calls.'

function requireNames(value) {
  if (!Array.isArray(value) || value.length === 0) throw new Error('"names" must contain at least one REA tool raw name')
  if (value.length > MAX_BATCH) throw new Error(`At most ${MAX_BATCH} tool names may be changed per call`)
  const names = []
  for (const name of value) { if (typeof name !== 'string' || !name.trim()) throw new Error('Every name must be a non-empty string'); names.push(name.trim()) }
  return [...new Set(names)]
}
function summarize(text, max = 240) { const s = String(text).replace(/\s+/g, ' ').trim(); return s.length > max ? s.slice(0, max - 3) + '...' : s }

export class ReaToolManager {
  constructor(options) {
    this.client = options.client; this.createAgentScope = options.createAgentScope; this.rootRegister = options.register
    this.log = options.log ?? (() => {}); this.metaName = options.metaName ?? META_TOOL_NAME
    this.agents = new Map(); this.catalog = null; this.metaDispose = null; this.started = false; this.disposed = false
    this.metaTool = {
      name: this.metaName, description: META_DESCRIPTION,
      parameters: { type: 'object', properties: { action: { type: 'string', enum: ACTIONS, description: 'search, load, unload, or loaded' }, query: { type: 'string', description: 'Keywords for action=search (required there).' }, names: { type: 'array', items: { type: 'string' }, description: '1-20 exact raw REA names for action=load or action=unload.' }, limit: { type: 'integer', description: 'Maximum search results from 1 to 20 (default 8).' } }, required: ['action'], additionalProperties: false },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      execute: (args, exec) => this.executeMeta(args, exec),
    }
  }
  start() { if (this.started) return; this.started = true; this.metaDispose = this.rootRegister(null, this.metaTool) }
  async executeMeta(args, exec) {
    if (this.disposed) throw new Error('REA lazy plugin is disposed')
    const action = args?.action; const agent = exec?.agent
    if (!ACTIONS.includes(action)) throw new Error(`Unknown action "${String(action)}"; use one of ${ACTIONS.join(', ')}`)
    if (action === 'search') { const limit = args.limit ?? 8; if (!Number.isInteger(limit) || limit < 1 || limit > 20) throw new Error('"limit" must be an integer from 1 to 20'); return this.search(args.query, limit) }
    if (action === 'load') return this.loadTools(agent, args.names)
    if (action === 'unload') return this.unloadTools(agent, args.names)
    return this.listLoaded(agent)
  }
  async _ensureCatalog() {
    if (!this.catalog || this.client.catalogDirty) {
      const raw = await this.client.listTools()
      const catalog = new Map(); const publicNames = new Set()
      for (const item of raw) {
        const desc = describeTool(item)
        if (publicNames.has(desc.publicName)) throw new Error(`REA tools produce a public-name collision at ${desc.publicName}`)
        desc.fingerprint = desc.description + '\u0000' + JSON.stringify(desc.inputSchema)
        publicNames.add(desc.publicName); catalog.set(desc.rawName, desc)
      }
      this.catalog = catalog; this.client.catalogDirty = false; this._reconcile()
    }
    return this.catalog
  }
  _reconcile() {
    for (const [agent, loads] of [...this.agents]) {
      for (const [raw, entry] of [...loads.registered]) {
        const desc = this.catalog?.get(raw)
        if (!desc) { try { entry.dispose() } catch {} loads.registered.delete(raw); continue }
        if (desc.fingerprint === entry.fingerprint) continue
        try { entry.dispose() } catch {} loads.registered.delete(raw)
        try { loads.registered.set(raw, { dispose: this.registerFor(loads.scope.ctx, desc), fingerprint: desc.fingerprint, publicName: desc.publicName }) }
        catch (error) { this.log(`could not refresh loaded REA tool ${raw}: ${error?.message ?? error}`) }
      }
      if (loads.registered.size === 0) { this.agents.delete(agent); try { void loads.scope.dispose() } catch {} }
    }
  }
  async search(query, limit) {
    if (typeof query !== 'string' || !query.trim()) throw new Error('action=search requires non-empty keywords in "query"')
    const catalog = await this._ensureCatalog(); const q = query.trim().toLowerCase(); const tokens = q.split(/[\s,;]+/).filter(Boolean)
    const scored = []
    for (const desc of catalog.values()) {
      const name = desc.rawName.toLowerCase(), text = desc.description.toLowerCase(); let score = 0
      if (name === q) score += 200; else if (name.includes(q)) score += 80
      if (text.includes(q)) score += 25
      for (const token of tokens) { if (name.includes(token)) score += 14; if (text.includes(token)) score += 3 }
      if (score > 0) scored.push({ desc, score })
    }
    scored.sort((a, b) => b.score - a.score || a.desc.rawName.localeCompare(b.desc.rawName))
    const shown = scored.slice(0, limit)
    if (!shown.length) return `No REA tools matched "${summarize(query, 100)}". Try a technical keyword such as a format, action, or tool name. Available catalog size: ${catalog.size}.`
    const lines = [`Matching REA tools: showing ${shown.length} of ${scored.length} matches (catalog size ${catalog.size}).`, 'These are names only; load the exact ones you need with action="load".']
    for (const { desc } of shown) lines.push(`- ${desc.rawName}: ${summarize(desc.description)}`)
    if (scored.length > shown.length) lines.push(`Refine the keywords or raise limit (maximum 20) to see more; ${scored.length - shown.length} matches are hidden.`)
    return lines.join('\n')
  }
  _definition(desc) {
    const manager = this
    return {
      name: desc.publicName, description: desc.description, parameters: desc.inputSchema,
      output: { schema: { type: 'object', additionalProperties: true }, render: (_args, value) => renderMcpResult(value) },
      execute: async (args, exec) => {
        if (manager.disposed) throw new Error('REA lazy plugin is disposed')
        const result = await manager.client.callTool(desc.rawName, args ?? {}, { signal: exec?.signal })
        if (result?.isError) { const text = renderMcpResult(result).map(b => b.text).join('\n'); throw new Error(text || `REA tool ${desc.rawName} failed`) }
        return result ?? {}
      },
    }
  }
  registerFor(scopeCtx, desc) { return this.rootRegister(scopeCtx, this._definition(desc)) }
  _requireAgent(agent, action) { if (!agent || typeof agent !== 'object') throw new Error(`action=${action} requires an agent context`); return agent }
  async loadTools(agent, requested) {
    this._requireAgent(agent, 'load'); const names = requireNames(requested); const catalog = await this._ensureCatalog()
    const unknown = names.filter(n => !catalog.has(n))
    if (unknown.length) throw new Error(`Unknown REA tool(s): ${unknown.join(', ')}. Use action="search" with keywords to discover exact names; nothing was loaded.`)
    const already = []; const loaded = []; let loads = this.agents.get(agent); const created = !loads
    if (!loads) loads = { scope: this.createAgentScope(agent), registered: new Map() }
    try {
      for (const raw of names) {
        if (loads.registered.has(raw)) { already.push(catalog.get(raw).publicName); continue }
        const desc = catalog.get(raw); const dispose = this.registerFor(loads.scope.ctx, desc)
        loads.registered.set(raw, { dispose, fingerprint: desc.fingerprint, publicName: desc.publicName }); loaded.push(desc.publicName)
      }
    } catch (error) {
      for (const raw of names) { const entry = loads.registered.get(raw); if (entry && loaded.includes(entry.publicName)) { try { entry.dispose() } catch {} loads.registered.delete(raw) } }
      if (created) { try { void loads.scope.dispose() } catch {} }
      throw new Error(`Could not register REA tool definitions: ${error?.message ?? error}. Nothing from this load was kept.`)
    }
    if (created) this.agents.set(agent, loads)
    const out = []
    if (loaded.length) out.push(`Loaded ${loaded.length} REA tool(s) for this agent: ${loaded.join(', ')}. They are available from your next step.`)
    if (already.length) out.push(`Already loaded: ${already.join(', ')}.`)
    return out.join('\n')
  }
  unloadTools(agent, requested) {
    this._requireAgent(agent, 'unload'); const names = requireNames(requested); const loads = this.agents.get(agent)
    if (!loads) return `No REA tools are currently loaded by this agent; nothing to unload (${names.join(', ')}).`
    const removed = [], absent = []
    for (const raw of names) { const entry = loads.registered.get(raw); if (!entry) { absent.push(raw); continue } try { entry.dispose() } catch {} loads.registered.delete(raw); removed.push(entry.publicName) }
    if (loads.registered.size === 0) { this.agents.delete(agent); try { void loads.scope.dispose() } catch {} }
    return [...(removed.length ? [`Unloaded: ${removed.join(', ')}.`] : []), ...(absent.length ? [`Not loaded: ${absent.join(', ')}.`] : [])].join('\n') || 'Nothing changed.'
  }
  listLoaded(agent) {
    this._requireAgent(agent, 'loaded'); const loads = this.agents.get(agent); const names = loads ? [...loads.registered.values()].map(e => e.publicName).sort() : []
    return names.length ? `Loaded REA tools for this agent (${names.length}): ${names.join(', ')}` : 'No REA tools are loaded by this agent.'
  }
  disposeAgent(agent) {
    const loads = this.agents.get(agent); if (!loads) return
    this.agents.delete(agent); try { for (const entry of loads.registered.values()) entry.dispose() } catch {} try { void loads.scope.dispose() } catch {}
  }
  dispose() {
    if (this.disposed) return; this.disposed = true
    for (const agent of [...this.agents.keys()]) this.disposeAgent(agent)
    try { this.metaDispose?.() } catch {} this.metaDispose = null
    this.client.close?.()
  }
}