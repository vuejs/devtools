import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { build } from 'vite'
import { describe, it } from 'vitest'
import type { Mode, Phase, Sample } from './browser/component-mount-page'

// Mounts a real Vue list in headless Chromium and measures what DevTools adds to the
// render while a panel is connected. Each row is a component with one nested component, so N rows mount 2N
// components. Opt in with BENCH=1; BENCH_ROWS, BENCH_RUNS and BENCH_OUT adjust it.
const ROWS = (process.env.BENCH_ROWS ?? '1000,5000,10000').split(',').map(Number)
const RUNS = Number(process.env.BENCH_RUNS ?? 5)
// BENCH_PHASE=remove measures clearing the mounted list instead of mounting it.
const PHASE = (process.env.BENCH_PHASE ?? 'mount') as Phase
// BENCH_MAX_BUFFERED raises the buffer limit so older code can be measured without drops.
const MAX_BUFFERED = Number(process.env.BENCH_MAX_BUFFERED) || undefined
// Without an installed hook, Vue's development build buffers every hook event for a
// later replay, so a page with the hook installed and no panel is the baseline.
const MODES: Mode[] = ['closed', 'collapsed', 'expanded']

describe.skipIf(!process.env.BENCH)('mounting a list in Chromium', () => {
  it('reports DevTools overhead per mode', { timeout: 1_800_000 }, async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'vue-devtools-bench-'))
    const browser = await chromium.launch({
      executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
      headless: true,
    })
    try {
      await build({
        configFile: false,
        logLevel: 'silent',
        mode: 'development',
        define: { 'process.env.NODE_ENV': '"development"', __DEV__: 'true' },
        resolve: { conditions: ['development'] },
        build: {
          outDir,
          minify: false,
          lib: {
            entry: fileURLToPath(new URL('./browser/component-mount-page.ts', import.meta.url)),
            formats: ['iife'],
            name: 'MountBench',
            fileName: () => 'bench.js',
          },
        },
      })
      const script = readFileSync(join(outDir, 'bench.js'), 'utf8')
      const page = await browser.newPage()
      await page.setContent('<!doctype html><html><body></body></html>')
      await page.addScriptTag({ content: script })
      const runBench = (mode: Mode, rows: number) =>
        page.evaluate(
          ([mode, rows, phase, maxBuffered]) =>
            (
              globalThis as unknown as {
                runMountBench(
                  mode: string,
                  rows: number,
                  phase: string,
                  maxBufferedEvents?: number,
                ): Promise<Sample>
              }
            ).runMountBench(mode, rows, phase, maxBuffered),
          [mode, rows, PHASE, MAX_BUFFERED] as const,
        )

      for (const mode of MODES) await runBench(mode, 200)
      // BENCH_PROFILE=out.cpuprofile records one expanded mount at the largest size.
      if (process.env.BENCH_PROFILE) {
        const session = await page.context().newCDPSession(page)
        await session.send('Profiler.enable')
        await session.send('Profiler.setSamplingInterval', { interval: 100 })
        await session.send('Profiler.start')
        await runBench((process.env.BENCH_PROFILE_MODE as Mode) ?? 'expanded', Math.max(...ROWS))
        const { profile } = await session.send('Profiler.stop')
        writeFileSync(process.env.BENCH_PROFILE, JSON.stringify(profile))
        return
      }
      const table: Array<Record<string, string | number>> = []
      for (const rows of ROWS) {
        // Alternate modes within each run so drift (GC, heap growth) hits all of them.
        const samples = new Map<Mode, Sample[]>(MODES.map((mode) => [mode, []]))
        for (let run = 0; run < RUNS; run++)
          for (const mode of MODES) samples.get(mode)!.push(await runBench(mode, rows))
        const baselineMs = median(samples.get('closed')!.map((sample) => sample.renderMs))
        for (const mode of MODES) {
          const modeSamples = samples.get(mode)!
          const renderMs = median(modeSamples.map((sample) => sample.renderMs))
          table.push({
            scenario: `${PHASE} ${rows * 2} components, ${mode}`,
            correct: modeSamples.every((sample) => sample.correct) ? 'yes' : 'NO',
            renderMs,
            longestTaskMs: median(modeSamples.map((sample) => sample.longestTaskMs)),
            treeReadyMs: median(modeSamples.map((sample) => sample.treeReadyMs)),
            overheadMs: round(renderMs - baselineMs),
          })
        }
      }
      console.table(table)
      if (process.env.BENCH_OUT)
        writeFileSync(process.env.BENCH_OUT, JSON.stringify(table, null, 2))
    } finally {
      await browser.close()
      rmSync(outDir, { recursive: true, force: true })
    }
  })
})

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  return round(sorted[Math.floor(sorted.length / 2)]!)
}

function round(value: number): number {
  return Math.round(value * 10) / 10
}
