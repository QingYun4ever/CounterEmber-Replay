'use strict'
// Minimal S3 client for Cloudflare R2 (AWS signature v4, no dependencies): put, list, delete.
const https = require('https')
const crypto = require('crypto')
const sha = (d) => crypto.createHash('sha256').update(d).digest('hex')
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest()
const enc = (s) => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())

// headers to send (with authorization); `path` already encoded, `query` an object
function sign ({ method, host, path, query = {}, headers = {}, payloadHash, accessKeyId, secretAccessKey, region = 'auto', now = new Date() }) {
  const ts = now.toISOString().replace(/[-:]|\.\d+/g, ''); const day = ts.slice(0, 8)
  const h = { ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()])), host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': ts }
  const names = Object.keys(h).sort()
  const qs = Object.keys(query).sort().map(k => `${enc(k)}=${enc(query[k])}`).join('&')
  const canon = [method, path, qs, names.map(n => `${n}:${h[n]}\n`).join(''), names.join(';'), payloadHash].join('\n')
  const scope = `${day}/${region}/s3/aws4_request`
  const key = [day, region, 's3', 'aws4_request'].reduce((k, x) => hmac(k, x), 'AWS4' + secretAccessKey)
  const sig = crypto.createHmac('sha256', key).update(['AWS4-HMAC-SHA256', ts, scope, sha(canon)].join('\n')).digest('hex')
  return { headers: { ...h, authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope},SignedHeaders=${names.join(';')},Signature=${sig}` }, qs }
}

class R2 {
  constructor ({ endpoint, bucket, accessKeyId, secretAccessKey }) { this.host = new URL(endpoint).host; this.bucket = bucket; this.id = { accessKeyId, secretAccessKey } }
  _req (method, key, { query, headers, body = Buffer.alloc(0) } = {}) {
    const path = '/' + enc(this.bucket) + (key ? '/' + key.split('/').map(enc).join('/') : '')
    const s = sign({ method, host: this.host, path, query, headers, payloadHash: sha(body), ...this.id })
    return new Promise((resolve, reject) => {
      const req = https.request({ host: this.host, method, path: path + (s.qs ? '?' + s.qs : ''), headers: { ...s.headers, 'content-length': body.length }, timeout: 120000 }, (res) => {
        let d = ''; res.setEncoding('utf8'); res.on('data', c => { d += c })
        res.on('error', reject)
        res.on('end', () => res.statusCode < 300 ? resolve(d) : reject(new Error(`R2 ${method}: HTTP ${res.statusCode} ${(d.match(/<Code>(.*?)<\/Code>/) || [])[1] || ''}`)))
      })
      req.on('timeout', () => req.destroy(new Error('R2 timeout'))); req.on('error', reject)
      req.end(body)
    })
  }

  put (key, body, headers) { return this._req('PUT', key, { body, headers }) }
  del (key) { return this._req('DELETE', key) }
  async list () { // key -> size
    const out = new Map(); let token
    do {
      const x = await this._req('GET', '', { query: { 'list-type': '2', ...(token && { 'continuation-token': token }) } })
      for (const m of x.matchAll(/<Contents>(.*?)<\/Contents>/gs)) out.set(m[1].match(/<Key>(.*?)<\/Key>/)[1], +m[1].match(/<Size>(\d+)<\/Size>/)[1])
      token = (x.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/) || [])[1]
    } while (token)
    return out
  }
}
module.exports = { R2, sign }
