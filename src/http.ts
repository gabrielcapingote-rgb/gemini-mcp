/**
 * Streamable HTTP transport, for running the server remotely.
 * Stateless: every request gets its own MCP server and transport.
 */

import { createServer as createHttpServer, IncomingMessage, ServerResponse } from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { logger } from './utils/logger.js'

const digest = (value: string) => createHash('sha256').update(value).digest()

function send(res: ServerResponse, status: number, body: object, headers: Record<string, string> = {}): void {
  res.writeHead(status, { 'content-type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

export async function startHttpServer(createServer: () => McpServer): Promise<void> {
  const token = process.env.MCP_AUTH_TOKEN
  if (!token) {
    // Without a token anyone who finds the URL could spend the Gemini quota
    logger.error('Error: MCP_AUTH_TOKEN environment variable is required for HTTP transport')
    process.exit(1)
  }
  const expected = digest(token)
  const matches = (candidate: string) => timingSafeEqual(digest(candidate), expected)
  const port = Number(process.env.PORT) || 8080

  async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = req.url?.split('?')[0]
    if (path === '/health') return send(res, 200, { status: 'ok' })
    if (path !== '/mcp' && !path?.startsWith('/mcp/')) {
      return send(res, 404, { error: 'Not found. The MCP endpoint is /mcp' })
    }
    // Clients that cannot set headers put the token in the URL: /mcp/<token>
    const bearer = req.headers.authorization?.match(/^Bearer (.*)$/)?.[1]
    const authorized = path === '/mcp' ? bearer !== undefined && matches(bearer) : matches(path.slice('/mcp/'.length))
    if (!authorized) {
      return send(res, 401, { error: 'Unauthorized' }, { 'www-authenticate': 'Bearer' })
    }
    // Stateless mode has no server-initiated stream or session to delete
    if (req.method !== 'POST') return send(res, 405, { error: 'Method not allowed' }, { allow: 'POST' })

    const server = createServer()
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined })
    res.on('close', () => {
      void transport.close()
      void server.close()
    })
    await server.connect(transport)
    await transport.handleRequest(req, res)
  }

  const httpServer = createHttpServer((req, res) => {
    handle(req, res).catch((error) => {
      logger.error('HTTP request failed:', error)
      if (!res.headersSent) send(res, 500, { error: 'Internal server error' })
    })
  })

  httpServer.listen(port, '0.0.0.0', () => logger.info(`MCP Gemini Server listening on port ${port} at /mcp`))

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      httpServer.close()
      process.exit(0)
    })
  }
}
