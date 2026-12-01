import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

export function startServer({ port, store, events, sendText, getStatus }) {
  const clients = new Set()
  // Loopback only by default — the daemon is never proxied through Caddy.
  const host = process.env.HOST || '127.0.0.1'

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

      if (pathname === '/api/maintenance/prune') {
        if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' })
        let body = ''
        for await (const chunk of req) body += chunk
        let retentionDays
        let persist = false
        if (body.trim()) {
          let parsed
          try {
            parsed = JSON.parse(body)
          } catch {
            return json(res, 400, { error: 'invalid JSON body' })
          }
          retentionDays = parsed?.retentionDays
          persist = Boolean(parsed?.persist)
        }
        if (retentionDays !== undefined) {
          const valid =
            (typeof retentionDays === 'number' && Number.isInteger(retentionDays) && retentionDays >= 0) ||
            retentionDays === 'off'
          if (!valid) return json(res, 400, { error: 'retentionDays must be an integer >= 0 or "off"' })
        }
        const result = store.pruneRaw(retentionDays, { persist })
        return json(res, 200, { ok: true, ...result })
      }

      const mediaMatch = pathname.match(/^\/api\/media\/([^/]+)\/([^/]+)$/)
      if (mediaMatch) {
        if (req.method !== 'GET') return json(res, 405, { error: 'method not allowed' })
        const chatJid = decodeURIComponent(mediaMatch[1])
        const messageId = decodeURIComponent(mediaMatch[2])
        const fromMe = url.searchParams.get('from_me')
        const record = store.getMediaRecord(chatJid, messageId, fromMe)
        if (!record || !record.rel_path) return json(res, 404, { error: 'media not found or expired' })
        const absPath = store.resolveMediaFilePath(record.rel_path)
        if (!absPath || !fs.existsSync(absPath)) return json(res, 404, { error: 'media file missing' })
        const baseMime = String(record.mime || '').split(';', 1)[0].trim().toLowerCase()
        const safeMime = /^(image\/(jpeg|jpg|png|webp|gif)|audio\/(ogg|opus|mpeg|mp3|mp4|aac|wav|webm))$/.test(baseMime)
          ? baseMime
          : 'application/octet-stream'
        const bytes = fs.readFileSync(absPath)
        res.writeHead(200, {
          'Content-Type': safeMime,
          'Content-Length': String(bytes.length),
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'private, max-age=3600',
        })
        return res.end(bytes)
      }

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

  server.listen(port, host, () => {
    console.log(`UI + API ready: http://${host}:${port}`)
  })

  return server
}
