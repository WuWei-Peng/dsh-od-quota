// Host-side regression tests for dsh-od-quota.
//
// Run with:  node --test test/od-quota-host.test.mjs
//
// Everything here is in-process: the real Host module is imported, `fetch` is
// stubbed, and the DSH services the plugin talks to are small fakes. No test
// touches the network, the profile directory, or the credential store.

import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import test from 'node:test'

import { Config, apply, maskEmail } from '../index.js'

const ENTRY_ID = 'od-quota'
const TEST_KEY_REF = 'OPENDESIGN_TEST_KEY'
const TEST_WORKSPACE = 'ws-test'

// The plugin's own first read is scheduled 1.5 s after apply (index.js's
// initial timeout). Polling resolves as soon as the publish lands; the timeout
// only matters when a regression leaves the write rejected.
const PUBLISH_TIMEOUT_MS = Number(process.env.OD_QUOTA_TEST_TIMEOUT_MS) > 0
  ? Number(process.env.OD_QUOTA_TEST_TIMEOUT_MS)
  : 4_000
const POLL_MS = 20

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitUntil(predicate, timeoutMs = PUBLISH_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await delay(POLL_MS)
  }
  return predicate()
}

/** Let the promise chain of an already-ticked job run to completion. */
async function settle(rounds = 3) {
  for (let index = 0; index < rounds; index += 1) {
    await new Promise((resolve) => setImmediate(resolve))
  }
}

/**
 * Mirrors the part of @deepseek-ai/dsh-hmr that matters to this plugin:
 * transactions are serialized, nested entry is rejected, and `run()` marks
 * every async resource created below it with the transaction value.
 */
class FakeHmr {
  constructor() {
    this.executing = new AsyncLocalStorage()
    this.operations = Promise.resolve()
    this.closing = false
    this.calls = 0
  }

  runExclusive(operation) {
    this.calls += 1
    if (this.executing.getStore()) {
      return Promise.reject(new Error('HMR transactions cannot be nested'))
    }
    const task = this.operations.then(async () => {
      if (this.closing) throw new Error('HMR is disposed')
      return this.executing.run(true, operation)
    })
    this.operations = task.catch(() => {})
    return task
  }
}

function makeLogger(logs) {
  const write = (level) => (...args) => {
    const text = args.map((arg) => {
      if (typeof arg === 'string') return arg
      if (arg instanceof Error) return `${arg.name}: ${arg.message}`
      return String(arg)
    }).join(' ')
    logs.push({ level, text })
  }
  return { info: write('info'), warn: write('warn'), error: write('error'), debug: write('debug') }
}

/**
 * A host-shaped fake. It intentionally supplies the common DSH service access
 * styles (`.get`, `ctx.inject`, and direct properties) so the test can verify
 * whichever context API the workaround uses.
 */
function createHarness(hmr, options = {}) {
  const logs = []
  const cleanups = []
  const listeners = new Map()
  const writes = []
  const injectDelays = options.injectDelays ?? {}
  const delayedServices = new Set(
    Object.keys(injectDelays).filter((name) => Number(injectDelays[name]) > 0),
  )
  const scheduledInjections = new Set()
  let revision = 0
  let updates = 0

  const values = {
    enabled: true,
    keyRef: TEST_KEY_REF,
    workspaceId: TEST_WORKSPACE,
    autoRefresh: true,
    refreshNonce: '',
    loginNonce: '',
    quotaJson: '',
    loginJson: '',
    ...options.values,
  }

  const settings = {
    writable: true,
    configure() {
      return () => {}
    },
    describe() {
      return [{ ns: ENTRY_ID, revision, value: { ...values } }]
    },
    async update(ns, patch, expectedRevision) {
      if (ns !== ENTRY_ID) throw new Error(`unexpected settings namespace "${ns}"`)
      return hmr.runExclusive(async () => {
        if (expectedRevision !== undefined && expectedRevision !== revision) {
          const error = new Error(`settings namespace "${ns}" changed since it was read`)
          error.code = 'SETTINGS_CONFLICT'
          throw error
        }
        Object.assign(values, patch)
        writes.push({ ...patch })
        revision += 1
        updates += 1
      })
    },
  }

  const credentials = {
    async resolve(ref) {
      return ref === TEST_KEY_REF ? { value: 'vela_ctrl_test_key' } : undefined
    },
    async set() {
      return { ok: true }
    },
    async unset() {
      return { ok: true }
    },
    async modifyRecord() {
      return { ok: true }
    },
    on() {
      return () => {}
    },
  }

  // Present for a possible switch to the documented configEditor.edit path.
  // Both write paths serialize through the same HMR transaction, as in DSH.
  const configEditor = {
    documentPath: 'fake-profile/cordis.patch.yml',
    entries() {
      return [{ options: { id: ENTRY_ID, name: 'dsh-od-quota', config: values }, fiber: ctx.fiber }]
    },
    async edit(_entry, change) {
      return hmr.runExclusive(async () => {
        const next = change({ ...values }, { ...values })
        if (next !== undefined) Object.assign(values, next)
        revision += 1
        updates += 1
      })
    },
  }

  const registerEffect = (fn) => {
    let cleanup
    let done = false
    cleanup = fn()
    const disposer = () => {
      if (done) return
      done = true
      if (typeof cleanup === 'function') cleanup()
    }
    cleanups.push(disposer)
    return disposer
  }

  const on = (event, listener) => {
    const group = listeners.get(event) ?? new Set()
    listeners.set(event, group)
    group.add(listener)
    return () => group.delete(listener)
  }

  const emit = (event, ...args) => {
    for (const listener of [...(listeners.get(event) ?? [])]) listener(...args)
  }

  const services = { settings, credentials, hmr, configEditor }

  const get = (name) => (delayedServices.has(name) ? undefined : services[name])

  const inject = (deps, callback) => {
    const names = Array.isArray(deps) ? deps : Object.keys(deps)
    const scoped = Object.create(ctx)
    for (const name of names) scoped[name] = services[name]
    const delay = Math.max(0, ...names.map((name) => Number(injectDelays[name]) || 0))
    if (delay > 0) {
      // Model an asynchronously mounted child fiber. Services with a configured
      // delay are not readable through ctx.get() until this callback runs.
      const released = names.filter((name) => delayedServices.has(name))
      const timer = setTimeout(() => {
        scheduledInjections.delete(timer)
        for (const name of released) delayedServices.delete(name)
        callback(scoped)
      }, delay)
      scheduledInjections.add(timer)
      return undefined
    }
    // Cordis activates the child fiber asynchronously; synchronous activation
    // here is a superset for the code under test and keeps tests deterministic.
    return callback(scoped)
  }

  const fiber = {
    uid: 1,
    state: 2,
    async dispose() {},
    async restart() {},
    entry: { options: { id: ENTRY_ID, name: 'dsh-od-quota', config: values } },
  }

  const ctx = {
    logger: makeLogger(logs),
    fiber,
    effect: registerEffect,
    get,
    inject,
    on,
    emit,
    settings,
    credentials,
    hmr,
    configEditor,
  }
  fiber.ctx = ctx

  const disposeAll = () => {
    for (const timer of scheduledInjections) clearTimeout(timer)
    scheduledInjections.clear()
    while (cleanups.length > 0) {
      const disposer = cleanups.pop()
      try {
        disposer()
      } catch (error) {
        logs.push({ level: 'cleanup-error', text: String(error) })
      }
    }
  }

  return {
    ctx,
    values,
    logs,
    writes,
    disposeAll,
    get updates() { return updates },
    get revision() { return revision },
  }
}

/**
 * Replace global fetch for one test. Every request is recorded, and an
 * unexpected URL throws instead of leaking onto the real network.
 */
function installFetchStub() {
  const calls = []
  const original = globalThis.fetch
  const state = { fail: false }
  const json = (body) => ({
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify(body)
    },
  })

  globalThis.fetch = async (input) => {
    const url = String(input)
    calls.push(url)
    if (state.fail) throw new TypeError('simulated network failure')
    if (url.endsWith('/billing/preflight')) {
      return json({
        codingPlan: {
          tier: 'go',
          eligible: true,
          windows: [{
            durationSeconds: 18000,
            usedCredits: '1',
            limitCredits: '100',
            remainingCredits: '99',
            resetsAt: '2026-12-23T15:00:00.000Z',
          }],
        },
      })
    }
    if (url.endsWith('/billing/summary')) {
      return json({
        balanceUsd: '1.0000',
        creditsPerUsd: 10000,
        membershipTier: 'go',
        subscriptionCurrentPeriodEnd: '2027-01-15T00:00:00.000Z',
      })
    }
    throw new Error(`unexpected network request in test: ${url}`)
  }

  return {
    calls,
    state,
    restore() {
      globalThis.fetch = original
    },
  }
}

function nestedErrorLogs(harness) {
  return harness.logs.filter((entry) => /cannot be nested/i.test(entry.text))
}

test('cold apply publishes a complete, nonce-stamped quota snapshot and migrates the email', async (t) => {
  const rawEmail = 'alice@example.com'
  const maskedEmail = maskEmail(rawEmail)
  const requestNonce = 'cold-nonce-1'
  const hmr = new FakeHmr()
  const harness = createHarness(hmr, {
    values: {
      refreshNonce: requestNonce,
      // Pre-mask persisted state: apply() must remember this label for the
      // quota snapshot and migrate loginJson to the masked form.
      loginJson: JSON.stringify({ status: 'ok', email: rawEmail }),
    },
  })
  const network = installFetchStub()
  t.after(() => {
    harness.disposeAll()
    network.restore()
  })

  apply(harness.ctx, harness.values)

  const published = await waitUntil(() => harness.updates >= 2
    && harness.values.quotaJson !== ''
    && JSON.parse(harness.values.loginJson).email === maskedEmail)
  assert.equal(
    published,
    true,
    `quotaJson/loginJson migration did not complete; updates=${harness.updates} logs=${JSON.stringify(harness.logs)}`,
  )
  assert.equal(harness.updates, 2, 'one quotaJson publish plus one loginJson migration publish')

  const quota = JSON.parse(harness.values.quotaJson)
  assert.equal(quota.status, 'ok')
  assert.equal(quota.windows.length, 1)
  assert.equal(quota.workspace, TEST_WORKSPACE)
  assert.ok(Number.isFinite(Date.parse(quota.asOf)), 'published asOf must be an ISO timestamp')
  assert.equal(quota.checkedAt, quota.asOf, 'a successful read completes at asOf')
  assert.ok(Date.parse(quota.startedAt) <= Date.parse(quota.asOf), 'startedAt must not follow asOf')
  assert.equal(quota.requestNonce, requestNonce)
  assert.equal(quota.email, maskedEmail)
  assert.ok(quota.email.endsWith('@example.com'), 'the domain is preserved')
  assert.equal(harness.values.quotaJson.includes(rawEmail), false, 'raw email must not be persisted in quotaJson')
  assert.equal(harness.values.quotaJson.includes('alice@'), false)

  const login = JSON.parse(harness.values.loginJson)
  assert.equal(login.status, 'ok')
  assert.equal(login.email, maskedEmail)
  assert.equal(harness.values.loginJson.includes(rawEmail), false, 'legacy raw email must be migrated out of loginJson')
  assert.equal(nestedErrorLogs(harness).length, 0, JSON.stringify(nestedErrorLogs(harness)))

  assert.deepEqual(
    network.calls.map((url) => new URL(url).pathname),
    [
      `/api/v1/workspaces/${TEST_WORKSPACE}/billing/preflight`,
      '/api/v1/billing/summary',
    ],
  )
  assert.ok(network.calls.every((url) => url.startsWith('https://amr-api.open-design.ai/')),
    'all requests must go to the stubbed control-plane origin')
})

test('apply() inside an HMR transaction still publishes through the workaround', async (t) => {
  const hmr = new FakeHmr()
  const harness = createHarness(hmr)
  const network = installFetchStub()
  t.after(() => {
    harness.disposeAll()
    network.restore()
  })

  // A registry reinstall / HMR reload activates the plugin inside an HMR
  // transaction. Timers created here inherit the transaction marker forever,
  // so publish() must remove that stale context before settings.update().
  hmr.executing.run(true, () => {
    apply(harness.ctx, harness.values)
  })
  assert.equal(hmr.executing.getStore(), undefined, 'the outer transaction has already settled')

  const published = await waitUntil(() => harness.updates > 0 && harness.values.quotaJson !== '')
  assert.equal(
    published,
    true,
    `quotaJson was not published after an HMR-scoped apply; updates=${harness.updates} `
      + `fetchCalls=${network.calls.length} hmrCalls=${hmr.calls} logs=${JSON.stringify(harness.logs)}`,
  )

  const quota = JSON.parse(harness.values.quotaJson)
  assert.equal(quota.status, 'ok')
  assert.ok(Number.isFinite(Date.parse(quota.asOf)))
  assert.equal(nestedErrorLogs(harness).length, 0, JSON.stringify(nestedErrorLogs(harness)))
  assert.ok(network.calls.length >= 2, 'the periodic read still fetched the control plane')
})

test('initial refresh waits for late credentials and clears a persisted pending login', async (t) => {
  const INITIAL_REFRESH_MS = 1_500
  // The credentials child mounts 200 ms after the initial refresh has already
  // started; a cold start must wait for it rather than declaring the plugin
  // unconfigured and starting a device sign-in.
  const CREDENTIALS_LATE_MS = 200
  const startupNonce = 'startup-nonce'
  const persistedPending = {
    status: 'pending',
    userCode: 'OLD123',
    activationUrl: 'https://open-design.ai/cloud/cli/activate?deviceId=old&userCode=OLD123',
    issuedAt: '2026-12-23T14:00:00.000Z',
    expiresAt: '2026-12-23T14:10:00.000Z',
    intervalMs: 2_000,
  }
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const hmr = new FakeHmr()
  const harness = createHarness(hmr, {
    injectDelays: { credentials: INITIAL_REFRESH_MS + CREDENTIALS_LATE_MS },
    values: {
      refreshNonce: startupNonce,
      loginJson: JSON.stringify(persistedPending),
    },
  })
  const network = installFetchStub()
  t.after(() => {
    try {
      harness.disposeAll()
    } finally {
      network.restore()
      t.mock.timers.reset()
    }
  })

  apply(harness.ctx, harness.values)

  // At 1500 ms the first refresh starts, but the credentials child has not
  // mounted yet. It must wait, not publish "unconfigured" or start sign-in.
  t.mock.timers.tick(INITIAL_REFRESH_MS)
  await settle()
  assert.equal(harness.updates, 0, 'a publish happened before credentials mounted')
  assert.equal(harness.writes.length, 0, 'no quota/login write should occur while credentials are pending')
  assert.equal(JSON.parse(harness.values.loginJson).status, 'pending',
    'the persisted pending label is left untouched until a read succeeds')
  assert.equal(network.calls.length, 0, 'no read or device authorization should start before the key resolves')

  // 200 ms later the credentials child mounts and releases the waiting read.
  t.mock.timers.tick(CREDENTIALS_LATE_MS)
  await settle(5)

  assert.equal(harness.updates, 2,
    `expected quotaJson + loginJson publishes; updates=${harness.updates} logs=${JSON.stringify(harness.logs)}`)
  const quota = JSON.parse(harness.values.quotaJson)
  assert.equal(quota.status, 'ok')
  assert.equal(quota.requestNonce, startupNonce)
  const login = JSON.parse(harness.values.loginJson)
  assert.equal(login.status, 'ok', 'the seeded pending label must be cleared after a successful read')

  const quotaWrites = harness.writes
    .filter((patch) => Object.hasOwn(patch, 'quotaJson'))
    .map((patch) => JSON.parse(patch.quotaJson))
  const loginWrites = harness.writes
    .filter((patch) => Object.hasOwn(patch, 'loginJson'))
    .map((patch) => JSON.parse(patch.loginJson))
  assert.equal(quotaWrites.some((snapshot) => snapshot.status === 'unconfigured'), false,
    'the delayed credentials must not produce an unconfigured quota publish')
  assert.equal(quotaWrites.at(-1)?.status, 'ok')
  assert.equal(loginWrites.some((snapshot) => snapshot.status === 'pending'), false,
    'the delayed credentials must not produce a spurious pending login publish')
  assert.equal(loginWrites.at(-1)?.status, 'ok')
  assert.equal(quotaWrites.length, 1)
  assert.equal(loginWrites.length, 1)

  assert.deepEqual(
    network.calls.map((url) => new URL(url).pathname),
    [
      `/api/v1/workspaces/${TEST_WORKSPACE}/billing/preflight`,
      '/api/v1/billing/summary',
    ],
    'only the quota read should run; no device-authorization request may be issued',
  )
})

test('every config field the Host writes is declared volatile', () => {
  const volatileFields = [
    'enabled',
    'keyRef',
    'workspaceId',
    'autoRefresh',
    'refreshNonce',
    'loginNonce',
    'quotaJson',
    'loginJson',
  ]

  assert.ok(Config.dict, 'Config must expose its object fields for this contract check')
  for (const field of volatileFields) {
    const node = Config.dict[field]
    assert.ok(node !== undefined, `${field} must be declared in Config`)
    assert.equal(node.meta?.volatile, true, `${field} must be .volatile() so Loader updates it in place`)
  }
})

test('maskEmail hides the local part, preserves the domain, and is idempotent', () => {
  assert.equal(maskEmail(undefined), undefined)
  assert.equal(maskEmail(''), undefined)

  const cases = [
    ['alice@example.com', '@example.com'],
    ['abcde@example.com', '@example.com'],
    ['verylonglocal@sub.example.org', '@sub.example.org'],
  ]
  for (const [raw, domain] of cases) {
    const masked = maskEmail(raw)
    assert.notEqual(masked, raw, `maskEmail must change ${raw}`)
    assert.equal(masked.endsWith(domain), true, `maskEmail must preserve the domain of ${raw}`)
    assert.ok(masked.includes('•••'), `maskEmail must hide part of ${raw}`)
    assert.equal(masked.includes(raw.slice(0, raw.lastIndexOf('@'))), false,
      `the full local part of ${raw} must not survive`)
    assert.equal(maskEmail(masked), masked, `maskEmail must be idempotent for ${raw}`)
  }

  // Short local parts are the edge case: the first masking pass shortens the
  // local part to the same shape as an already-masked address.
  for (const raw of [
    'a@example.com',
    'ab@example.com',
    'abc@example.com',
    'abcd@example.com',
    'abcde@example.com',
  ]) {
    const once = maskEmail(raw)
    assert.ok(once.endsWith('@example.com'), `maskEmail must preserve the domain of ${raw}`)
    assert.equal(maskEmail(once), once, `maskEmail must be idempotent for ${raw}`)
  }

  assert.equal(maskEmail('not-an-email'), '•••')
})

test('a changed refreshNonce forces a fresh read stamped with that nonce', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const hmr = new FakeHmr()
  const harness = createHarness(hmr, { values: { refreshNonce: 'initial-nonce' } })
  const network = installFetchStub()
  t.after(() => {
    try {
      harness.disposeAll()
    } finally {
      network.restore()
      t.mock.timers.reset()
    }
  })

  apply(harness.ctx, harness.values)
  t.mock.timers.tick(1_500)
  await settle()
  assert.equal(harness.updates, 1, `initial publish failed; logs=${JSON.stringify(harness.logs)}`)
  const first = JSON.parse(harness.values.quotaJson)
  assert.equal(first.requestNonce, 'initial-nonce')
  const readsBefore = network.calls.length

  // A page click only writes this volatile field. The one-second config watch
  // must see it and start a read before the 60-second poll would be due.
  harness.values.refreshNonce = 'manual-refresh-1'
  t.mock.timers.tick(1_000)
  await settle(5)

  assert.equal(harness.updates, 2, `manual refresh did not publish; logs=${JSON.stringify(harness.logs)}`)
  assert.ok(network.calls.length > readsBefore, 'manual refresh did not fetch the control plane')
  const second = JSON.parse(harness.values.quotaJson)
  assert.equal(second.requestNonce, 'manual-refresh-1')
  assert.equal(second.status, 'ok')
  assert.ok(Date.parse(second.asOf) > Date.parse(first.asOf), 'the refreshed asOf must advance')
})

test('a failed read keeps the last good asOf and advances checkedAt/failedAt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
  const hmr = new FakeHmr()
  const harness = createHarness(hmr, { values: { refreshNonce: 'good-nonce' } })
  const network = installFetchStub()
  t.after(() => {
    try {
      harness.disposeAll()
    } finally {
      network.restore()
      t.mock.timers.reset()
    }
  })

  apply(harness.ctx, harness.values)
  t.mock.timers.tick(1_500)
  await settle()
  assert.equal(harness.updates, 1, `initial publish failed; logs=${JSON.stringify(harness.logs)}`)
  const good = JSON.parse(harness.values.quotaJson)
  assert.equal(good.status, 'ok')
  assert.ok(Number.isFinite(Date.parse(good.asOf)))

  // The next read fails. A failure must not pretend the old numbers were just
  // read: asOf stays on the last success while failedAt/checkedAt move on.
  network.state.fail = true
  harness.values.refreshNonce = 'failure-nonce'
  t.mock.timers.tick(1_000)
  await settle(5)

  assert.equal(harness.updates, 2, `failed read did not publish a stale snapshot; logs=${JSON.stringify(harness.logs)}`)
  const stale = JSON.parse(harness.values.quotaJson)
  assert.equal(stale.status, 'stale')
  assert.equal(stale.asOf, good.asOf, 'a failure must preserve the last successful asOf')
  assert.equal(stale.staleSince, good.asOf)
  assert.equal(stale.failedAt, stale.checkedAt)
  assert.ok(Date.parse(stale.checkedAt) > Date.parse(good.checkedAt), 'checkedAt must advance on failure')
  assert.ok(Date.parse(stale.failedAt) > Date.parse(good.checkedAt), 'failedAt must advance on failure')
  assert.equal(stale.requestNonce, 'failure-nonce')
  assert.equal(stale.error?.kind, 'network')
  assert.deepEqual(stale.windows, good.windows, 'the last good numbers must survive a failed read')
  assert.equal(nestedErrorLogs(harness).length, 0, JSON.stringify(nestedErrorLogs(harness)))
})

test('disposing the plugin effects stops its scheduler and pending initial read', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] })
  const hmr = new FakeHmr()
  const harness = createHarness(hmr)
  const network = installFetchStub()
  t.after(() => {
    try {
      harness.disposeAll()
    } finally {
      network.restore()
      t.mock.timers.reset()
    }
  })

  apply(harness.ctx, harness.values)

  // The first read is scheduled at 1500 ms; nothing is fetched before that.
  assert.equal(network.calls.length, 0)
  t.mock.timers.tick(1_500)
  await settle()
  assert.equal(harness.updates, 1, `initial publish failed; logs=${JSON.stringify(harness.logs)}`)
  assert.equal(harness.values.quotaJson === '' ? false : JSON.parse(harness.values.quotaJson).status, 'ok')

  const readsBeforeDispose = network.calls.length
  harness.disposeAll()

  // If any interval or timeout survived disposal, ten minutes of fake time
  // would fire the poll tick and issue more reads.
  t.mock.timers.tick(10 * 60_000)
  await settle()
  assert.equal(network.calls.length, readsBeforeDispose, 'a scheduler timer outlived its effect')
  assert.equal(harness.updates, 1, 'a disposed plugin must not publish again')
})
