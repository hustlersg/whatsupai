import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export function startServer({ port, store, events, sendText, getStatus }) {
  const clients = new Set()

  events.on('broadcast', (data) => {
    const payload = `data: ${JSON.stringify(data)}\n\n`
    for (const res of clients) {
      try {
        res.write(payload)
      } catch {
        clients.delete(res)
      }
    }
  })

  const json = (res, code, body) => {
    res.writeHead(code, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`)
    const pathname = url.pathname

    if (pathname === '/api/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      })
      res.write(`data: ${JSON.stringify({ type: 'hello', ...getStatus() })}\n\n`)
      clients.add(res)
      const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000)
      req.on('close', () => {
        clearInterval(heartbeat)
        clients.delete(res)
      })
      return
    }

    try {
      if (pathname === '/api/status') return json(res, 200, getStatus())
      if (pathname === '/api/chats') return json(res, 200, store.listChats())

      const chatMatch = pathname.match(/^\/api\/chats\/(.+?)\/(messages|send)$/)
      if (chatMatch) {
        const jid = decodeURIComponent(chatMatch[1])
        if (chatMatch[2] === 'messages') {
          const after = url.searchParams.get('after')
          const limit = Math.min(Number(url.searchParams.get('limit')) || 50, 200)
          return json(res, 200, store.getMessages(jid, { after: after ? Number(after) : undefined, limit }))
        }
        if (req.method === 'POST') {
          let body = ''
          for await (const chunk of req) body += chunk
          const { text } = JSON.parse(body || '{}')
          if (!text) return json(res, 400, { error: 'text required' })
          try {
            const result = await sendText(jid, text)
            return json(res, 200, { ok: true, id: result?.key?.id })
          } catch (err) {
            return json(res, 503, { error: `send failed (device not linked?): ${err.message}` })
          }
        }
        return json(res, 405, { error: 'method not allowed' })
      }

      if (pathname === '/' || pathname === '/index.html') {
        const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'))
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        return res.end(html)
      }

      json(res, 404, { error: 'not found' })
    } catch (err) {
      json(res, 500, { error: err.message })
    }
  })

  server.listen(port, () => {
    console.log(`UI + API ready: http://localhost:${port}`)
  })

  return server
}
