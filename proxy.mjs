#!/usr/bin/env node

import path from 'node:path'

import { createAvailabilityStore } from './src/availability.mjs'
import { createCallLog } from './src/calls.mjs'
import { loadRuntimeConfig, resolveUpstreamSettings } from './src/config.mjs'
import { createConfigStore } from './src/config-store.mjs'
import { createFreeModelNoticeStore } from './src/free-model-notices.mjs'
import { createCatalogService, refreshCatalogForConfig } from './src/models.mjs'
import { createGatewayServer } from './src/proxy.mjs'
import { createFreePool } from './src/routing.mjs'

const baseDir = import.meta.dirname

function fail(message) {
  console.error(message)
  process.exit(1)
}

let runtime
try {
  runtime = loadRuntimeConfig(process.env, { baseDir })
} catch (error) {
  fail(`Configuration error: ${error.message}`)
}

// Load or create the persisted config (and virtual keys) before serving traffic
// so a corrupt or unreadable config fails fast at startup.
let configStore
try {
  configStore = createConfigStore({ filePath: path.join(runtime.dataDir, 'config.json') })
  configStore.get()
} catch (error) {
  fail(`Configuration error: ${error.message}`)
}

let startupUpstream
try {
  startupUpstream = resolveUpstreamSettings(runtime, configStore.get())
} catch (error) {
  fail(`Configuration error: ${error.message}`)
}

const catalog = createCatalogService({
  cacheFile: path.join(runtime.dataDir, 'models.json'),
})
const callLog = createCallLog({
  filePath: path.join(runtime.dataDir, 'calls.jsonl'),
})
const availabilityStore = createAvailabilityStore({
  filePath: path.join(runtime.dataDir, 'model-availability.json'),
})
const freeModelNoticeStore = createFreeModelNoticeStore({
  filePath: path.join(runtime.dataDir, 'free-model-notices.json'),
})
const freePool = createFreePool({ availabilityStore })
// Mounts the admin API; the single-file dashboard HTML is served from this path.
const adminHtmlPath = path.join(baseDir, 'public', 'admin.html')

const server = createGatewayServer({
  runtime,
  configStore,
  catalog,
  callLog,
  freePool,
  freeModelNoticeStore,
  adminHtmlPath,
})

server.on('error', (error) => {
  console.error(`Gateway server error: ${error.message}`)
  process.exitCode = 1
})

function formatHost(host) {
  if (typeof host !== 'string' || host === '') return '127.0.0.1'
  return host.includes(':') && !host.startsWith('[') ? `[${host}]` : host
}

/**
 * The dashboard/API is loopback-only regardless of the bind address, so the
 * printed dashboard URL always points at loopback even when the proxy listens
 * on a LAN address such as 0.0.0.0.
 */
function dashboardHostFor(host) {
  const candidate = String(host).toLowerCase()
  if (candidate === '127.0.0.1' || candidate === 'localhost' || candidate === '::1' || candidate === '[::1]') {
    return candidate === '[::1]' ? '::1' : candidate
  }
  return '127.0.0.1'
}

let refreshTimer = null

// Catalog refresh is non-blocking: requests are served while it runs, and
// config-store failures are logged without taking the gateway down.
function runCatalogRefresh() {
  refreshCatalogForConfig({
    runtime,
    configStore,
    catalog,
    noticeStore: freeModelNoticeStore,
  }).catch((error) => {
    const reason = error?.message ?? 'unknown error'
    console.error(`Catalog refresh failed: ${reason}`)
  })
}

server.listen(runtime.port, runtime.host, () => {
  const address = server.address()
  const port =
    address !== null && typeof address === 'object' && typeof address.port === 'number'
      ? address.port
      : runtime.port
  const listenUrl = `http://${formatHost(runtime.host)}:${port}`
  const dashboardUrl = `http://${formatHost(dashboardHostFor(runtime.host))}:${port}/admin`

  console.log(`OpenCode Go gateway listening on ${listenUrl}`)
  console.log(`Upstream: ${startupUpstream.baseUrl}`)
  console.log(`Dashboard: ${dashboardUrl}`)
  console.log(
    `Upstream API key: ${startupUpstream.apiKey === null ? 'not configured' : 'configured'}`,
  )

  runCatalogRefresh()
  refreshTimer = setInterval(runCatalogRefresh, runtime.catalogRefreshMs)
  refreshTimer.unref?.()
})

let shuttingDown = false
function shutdown(signal) {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`Received ${signal}, shutting down...`)
  if (refreshTimer !== null) {
    clearInterval(refreshTimer)
    refreshTimer = null
  }
  server.close(() => process.exit(0))
  server.closeIdleConnections?.()
  setTimeout(() => process.exit(1), 5000).unref()
}

process.on('SIGINT', () => shutdown('SIGINT'))
process.on('SIGTERM', () => shutdown('SIGTERM'))
