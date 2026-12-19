/** dsh-rea 1.7.0: lazy REA MCP adapter for DeepSeek Harness. */
import { createScope } from '@deepseek-ai/dsh-scope'
import { ReaMcpClient } from './mcp-stdio.js'
import { ReaToolManager } from './manager.js'

export const name = 'dsh-rea'
export const inject = ['tools']

export function apply(ctx) {
  const client = new ReaMcpClient()
  const manager = new ReaToolManager({
    client,
    createAgentScope: (agent) => createScope(ctx, agent),
    register: (scopeCtx, definition) => (scopeCtx ?? ctx.tools).register(definition),
    log: (message) => { try { ctx.logger?.info?.(message) } catch {} },
  })
  manager.start()
  ctx.on('agent/disposed', ({ agent }) => manager.disposeAgent(agent))
  ctx.effect(() => () => manager.dispose(), 'dsh-rea lazy lifecycle')
}
