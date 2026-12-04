// Short, bounded load test for one URL (SC-009 capacity measurement).
//
//   node deploy/smoke/load.mjs <url> [total=300] [concurrency=10]
//
// Prints status counts and latency percentiles. Dependency-free on purpose.
const [url, totalArg = '300', concurrencyArg = '10'] = process.argv.slice(2)
if (!url) {
  console.error('usage: node load.mjs <url> [total] [concurrency]')
  process.exit(2)
}
const total = Number(totalArg)
const concurrency = Number(concurrencyArg)
const latencies = []
const statuses = new Map()
let next = 0

async function worker() {
  while (next < total) {
    next += 1
    const started = performance.now()
    let status = 'error'
    try {
      const response = await fetch(url, { redirect: 'manual' })
      await response.arrayBuffer()
      status = String(response.status)
    } catch {
      // counted as "error"
    }
    latencies.push(performance.now() - started)
    statuses.set(status, (statuses.get(status) ?? 0) + 1)
  }
}

const started = performance.now()
await Promise.all(Array.from({ length: concurrency }, worker))
const seconds = (performance.now() - started) / 1000
latencies.sort((a, b) => a - b)
const pct = (p) =>
  latencies[
    Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))
  ].toFixed(0)
process.stdout.write(
  JSON.stringify({
    url,
    requests: latencies.length,
    concurrency,
    seconds: Number(seconds.toFixed(1)),
    rps: Number((latencies.length / seconds).toFixed(1)),
    statuses: Object.fromEntries(statuses),
    ms: {
      p50: pct(50),
      p95: pct(95),
      p99: pct(99),
      max: latencies.at(-1).toFixed(0),
    },
  }) + '\n',
)
