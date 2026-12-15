import { after, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'

import { apply } from '../index.js'

const originalFetch = globalThis.fetch
let profileDir = ''
let hermes
let routes

function json(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function installFakeHermes({ failures = [] } = {}) {
  const state = {
    sessions: new Map(),
    messages: new Map(),
    nextId: 1,
    calls: [],
    failures,
  }
  globalThis.fetch = async (url, init = {}) => {
    const path = new URL(url).pathname
    const method = init.method ?? 'GET'
    const body = typeof init.body === 'string' ? JSON.parse(init.body) : undefined
    state.calls.push({ method, path, body })

    const injected = state.failures.shift()
    if (injected !== undefined) return json(injected.status, injected.payload)

    if (method === 'POST' && path === '/api/sessions') {
      const title = typeof body?.title === 'string' ? body.title : ''
      if (title !== '') {
        for (const session of state.sessions.values()) {
          if (session.title === title) {
            return json(400, {
              error: {
                code: 'invalid_title',
                message: `Title '${title}' is already in use by session ${session.id}`,
              },
            })
          }
        }
      }
      const id = `api_test_${state.nextId++}`
      const session = {
        id,
        title,
        model: '',
        source: 'api_server',
        started_at: 1700000000,
        last_active: 1700000000,
        message_count: 0,
      }
      state.sessions.set(id, session)
      return json(201, { object: 'hermes.session', session })
    }

    const patchMatch = /^\/api\/sessions\/([^/]+)$/.exec(path)
    if (method === 'PATCH' && patchMatch !== null) {
      const id = decodeURIComponent(patchMatch[1])
      const session = state.sessions.get(id)
      if (session === undefined) {
        return json(404, { error: { code: 'session_not_found', message: 'Session not found' } })
      }
      const title = typeof body?.title === 'string' ? body.title : ''
      if (title !== '') {
        for (const other of state.sessions.values()) {
          if (other.id !== id && other.title === title) {
            return json(400, {
              error: {
                code: 'invalid_title',
                message: `Title '${title}' is already in use by session ${other.id}`,
              },
            })
          }
        }
      }
      session.title = title
      return json(200, { object: 'hermes.session', session })
    }

    const messagesMatch = /^\/api\/sessions\/([^/]+)\/messages$/.exec(path)
    if (method === 'GET' && messagesMatch !== null) {
      const id = decodeURIComponent(messagesMatch[1])
      if (!state.sessions.has(id)) {
        return json(404, { error: { code: 'session_not_found', message: 'Session not found' } })
      }
      const data = state.messages.get(id) ?? []
      return json(200, { object: 'list', data, total: data.length, has_more: false })
    }

    return json(404, { error: { code: 'not_found', message: `no fake route for ${method} ${path}` } })
  }
  return state
}

function seedSession(id, title) {
  hermes.sessions.set(id, { id, title, source: 'api_server', started_at: 1, last_active: 1 })
}

function seedMessages(id, rows) {
  hermes.messages.set(id, rows.map((row, index) => ({
    id: `${id}-m${index}`,
    session_id: id,
    role: row.role,
    content: row.content,
    created_at: 1700000000 + index,
  })))
}

function callHost(method, params = {}) {
  return new Promise((resolve, reject) => {
    const body = Buffer.from(JSON.stringify({ method, params }))
    const req = Readable.from([body])
    req.method = 'POST'
    req.headers = { host: '127.0.0.1' }
    req.socket = { remoteAddress: '127.0.0.1' }
    const res = {
      writeHead() {},
      end(data) {
        try {
          resolve(JSON.parse(Buffer.from(data).toString('utf8')))
        } catch (error) {
          reject(error)
        }
      },
    }
    Promise.resolve(routes.get('/hermes-nook/api').handler(req, res)).catch(reject)
  })
}

beforeEach(() => {
  if (profileDir === '') profileDir = mkdtempSync(join(tmpdir(), 'hermes-nook-test-'))
  process.env.DSH_PROFILE_DIR = profileDir
  hermes = installFakeHermes()
  routes = new Map()
  const ctx = {
    logger: { info() {}, warn() {}, debug() {} },
    inject(_deps, callback) {
      callback({
        webServer: { register(route) { routes.set(route.path, route); return () => {} } },
        effect(fn) { fn() },
      })
    },
  }
  apply(ctx, { endpoint: 'http://hermes.test', apiKey: 'test-key', hermesRuntime: 'remote' })
})

after(() => {
  globalThis.fetch = originalFetch
  if (profileDir !== '') rmSync(profileDir, { recursive: true, force: true })
})

test('creates a session with the requested title when it is free', async () => {
  const result = await callHost('createChatSession', { title: 'hello world' })
  assert.equal(result.ok, true)
  assert.equal(result.value.title, 'hello world')
  assert.equal(hermes.calls.length, 1)
  assert.deepEqual(hermes.calls[0].body, { title: 'hello world' })
})

test('repeated titles get incrementing suffixes instead of blocking creation', async () => {
  seedSession('api_existing', '你好')

  const second = await callHost('createChatSession', { title: '你好' })
  assert.equal(second.ok, true)
  assert.equal(second.value.title, '你好 #2')

  const third = await callHost('createChatSession', { title: '你好' })
  assert.equal(third.ok, true)
  assert.equal(third.value.title, '你好 #3')
  assert.notEqual(second.value.id, third.value.id)
  assert.equal(hermes.sessions.size, 3)
})

test('skips numbered titles that are already taken', async () => {
  seedSession('api_existing', 'hello')
  seedSession('api_existing_2', 'hello #2')

  const created = await callHost('createChatSession', { title: 'hello' })
  assert.equal(created.ok, true)
  assert.equal(created.value.title, 'hello #3')
})

test('keeps numbered titles within Hermes\' 100 character limit', async () => {
  const longTitle = '长'.repeat(100)
  seedSession('api_existing', longTitle)

  const created = await callHost('createChatSession', { title: longTitle })
  assert.equal(created.ok, true)
  assert.equal(created.value.title, `${'长'.repeat(97)} #2`)
  assert.equal(created.value.title.length, 100)
})

test('creates an untitled session when the title is rejected for another reason', async () => {
  hermes.failures.push({
    status: 400,
    payload: { error: { code: 'invalid_title', message: 'Title too long' } },
  })

  const created = await callHost('createChatSession', { title: 'hello' })
  assert.equal(created.ok, true)
  assert.equal(created.value.title, '')
  assert.equal(hermes.sessions.size, 1)
  assert.deepEqual(hermes.calls.at(-1).body, {})
})

test('does not swallow non-title Hermes errors', async () => {
  hermes.failures.push({
    status: 500,
    payload: { error: { code: 'internal_error', message: 'boom' } },
  })

  const result = await callHost('createChatSession', { title: 'hello' })
  assert.equal(result.ok, false)
  assert.match(result.error, /boom/)
  assert.equal(hermes.calls.length, 1)
  assert.equal(hermes.sessions.size, 0)
})

test('creates an untitled session when no title is supplied', async () => {
  const created = await callHost('createChatSession', {})
  assert.equal(created.ok, true)
  assert.equal(created.value.title, '')
  assert.deepEqual(hermes.calls[0].body, {})
})

test('titles a new session from the first reply instead of the repeated quick prompt', async () => {
  const first = await callHost('createChatSession', {})
  seedMessages(first.value.id, [
    { role: 'user', content: '帮我总结这个仓库' },
    { role: 'assistant', content: '## dsh-hermes-nook 仓库概览\n\n这个仓库是 DeepSeek Harness 的独立聊天插件。' },
  ])
  const titledFirst = await callHost('autoTitleChatSession', { sessionId: first.value.id })
  assert.equal(titledFirst.ok, true)
  assert.equal(titledFirst.value.title, 'dsh-hermes-nook 仓库概览')

  const second = await callHost('createChatSession', {})
  seedMessages(second.value.id, [
    { role: 'user', content: '帮我总结这个仓库' },
    { role: 'assistant', content: '## 修复会话标题重复问题\n\n现在标题来自首轮回复内容。' },
  ])
  const titledSecond = await callHost('autoTitleChatSession', { sessionId: second.value.id })
  assert.equal(titledSecond.ok, true)
  assert.equal(titledSecond.value.title, '修复会话标题重复问题')
  assert.ok(!titledSecond.value.title.includes('#2'))
  assert.notEqual(titledFirst.value.title, titledSecond.value.title)
})

test('skips acknowledgements, markdown noise and generic lead-ins in the first reply', async () => {
  const created = await callHost('createChatSession', {})
  seedMessages(created.value.id, [
    { role: 'user', content: '帮我总结这个仓库' },
    {
      role: 'assistant',
      content: '好的，下面是我对这个仓库的总结：\n\n```text\nignored code\n```\n\n**这是一个用于 DeepSeek Harness 的独立 Hermes 聊天面板**，支持流式输出。',
    },
  ])
  const titled = await callHost('autoTitleChatSession', { sessionId: created.value.id })
  assert.equal(titled.ok, true)
  assert.equal(titled.value.title, '这是一个用于 DeepSeek Harness 的独立 Hermes 聊天面板')
})

test('uses the next meaningful title candidate when the first one is already taken', async () => {
  seedSession('api_existing', '仓库概览')
  const created = await callHost('createChatSession', {})
  seedMessages(created.value.id, [
    { role: 'user', content: '帮我总结这个仓库' },
    { role: 'assistant', content: '## 仓库概览\n\n这是一个独立的 Hermes 聊天面板，支持流式输出。' },
  ])
  const titled = await callHost('autoTitleChatSession', { sessionId: created.value.id })
  assert.equal(titled.ok, true)
  assert.ok(titled.value.title.startsWith('这是一个独立的 Hermes 聊天面板'))
  assert.ok(!titled.value.title.includes('#'))
})

test('only appends a numeric suffix when every extracted candidate is identical and taken', async () => {
  seedSession('api_existing', '唯一主题')
  const created = await callHost('createChatSession', {})
  seedMessages(created.value.id, [
    { role: 'user', content: '重复的快捷问题' },
    { role: 'assistant', content: '## 唯一主题\n\n唯一主题' },
  ])
  const titled = await callHost('autoTitleChatSession', { sessionId: created.value.id })
  assert.equal(titled.ok, true)
  assert.equal(titled.value.title, '唯一主题 #2')
})

test('leaves Hermes\' own title alone when the first reply has no title-like content', async () => {
  seedSession('api_test_1', '你好')
  seedMessages('api_test_1', [
    { role: 'user', content: '你好' },
    { role: 'assistant', content: '好的！' },
  ])
  const titled = await callHost('autoTitleChatSession', { sessionId: 'api_test_1' })
  assert.equal(titled.ok, true)
  assert.equal(titled.value, null)
  assert.equal(hermes.calls.filter((call) => call.method === 'PATCH').length, 0)
  assert.equal(hermes.sessions.get('api_test_1').title, '你好')
})

test('keeps generated titles short and within Hermes\' title limit', async () => {
  const created = await callHost('createChatSession', {})
  seedMessages(created.value.id, [
    { role: 'user', content: '很长的回复' },
    { role: 'assistant', content: '这是一个非常非常长的解释，'.repeat(20) },
  ])
  const titled = await callHost('autoTitleChatSession', { sessionId: created.value.id })
  assert.equal(titled.ok, true)
  assert.ok(Array.from(titled.value.title).length <= 44)
  assert.ok(Array.from(titled.value.title).length >= 10)
  assert.ok(titled.value.title.length <= 100)
})
