import { defineConfig, loadEnv } from 'vite'
import vue from '@vitejs/plugin-vue'
import path from 'path'
import { cpSync, existsSync, readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import './scripts/patch-vela.mjs'
import './scripts/patch-pinets.mjs'
import { chartWorkspaceNotices } from './scripts/chart-workspace-notices.mjs'
import { searchPages } from './scripts/search-pages.mjs'

const velaPatchRevision = createHash('sha256')
  .update(readFileSync(path.resolve(__dirname, 'scripts/patch-vela.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'scripts/vela-feedback.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'scripts/vela-navigation.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'scripts/vela-price-charts.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'src/modules/chartWorkspace/tickCoordinates.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'scripts/vela-pine-price-charts.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'scripts/vela-second-intervals.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'scripts/vela-tick-charts.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'scripts/vela-preset-colors.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'src/modules/chartWorkspace/presetColors.mjs')))
  .update(readFileSync(path.resolve(__dirname, 'scripts/patch-pinets.mjs')))
  .digest('hex')

const DEV_FRONTEND_HOST = process.env.OPENTRADING_FRONTEND_HOST ?? '127.0.0.1'
const DEV_FRONTEND_PORT = Number(process.env.OPENTRADING_FRONTEND_PORT ?? 4173)
const DEV_API_HOST = process.env.OPENTRADING_API_HOST ?? '127.0.0.1'
const DEV_API_PORT = Number(process.env.OPENTRADING_API_PORT ?? 8000)
const DEV_API_TARGET = `http://${DEV_API_HOST}:${DEV_API_PORT}`

function searchOptions(mode) {
  const env = loadEnv(mode, __dirname, 'VITE_')
  return {
    publicSite: env.VITE_PUBLIC_SITE === 'true',
    origin: env.VITE_PUBLIC_ORIGIN,
    verification: env.VITE_GOOGLE_SITE_VERIFICATION,
  }
}

function publicAssetsWithoutLocalReports() {
  let config
  return {
    name: 'public-assets-without-local-reports',
    apply: 'build',
    configResolved(resolved) { config = resolved },
    writeBundle() {
      const source = path.resolve(config.root, 'public')
      if (existsSync(source)) cpSync(source, config.build.outDir, {
        recursive: true,
        filter: file => !/^btc-ema20-.*\.html$/i.test(path.basename(file)),
      })
    },
  }
}

// https://vite.dev/config/
export default defineConfig(({ mode }) => {
  const search = searchOptions(mode)
  return {
  define: { __INTLIFY_JIT_COMPILATION__: true },
  plugins: [vue(), chartWorkspaceNotices(), searchPages(search), ...(search.publicSite ? [publicAssetsWithoutLocalReports()] : [])],
  // Re-optimize the chart runtime when a local Vela correction changes.
  optimizeDeps: {
    include: ['@luxalgo/vela-pinets'],
    esbuildOptions: {
      define: { __OPENTRADING_VELA_PATCH_REVISION__: JSON.stringify(velaPatchRevision) },
    },
  },
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    host: DEV_FRONTEND_HOST,
    port: DEV_FRONTEND_PORT,
    strictPort: true,
    proxy: {
      '/api': {
        target: DEV_API_TARGET,
        changeOrigin: true,
        ws: true,
        // rewrite: (path) => path.replace(/^\/api/, ''), // FastAPI有/api前缀，不需要rewrite
      }
    }
  },
  build: {
    copyPublicDir: !search.publicSite,
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Shared preload/CommonJS helpers are also used by the app shell.
          // Putting them in Monaco would preload the entire optional editor.
          if (id.includes('commonjsHelpers') || id.includes('preload-helper')) return 'runtime-vendor'
          if (id.includes('node_modules')) {
            // Keep optional editors and chart runtimes out of the app shell.
            // A shared catch-all vendor chunk otherwise preloads all of them.
            if (id.includes('monaco-editor')) return 'editor-vendor'
            if (id.includes('@luxalgo/vela-pinets') || id.includes('/pinets/')) return 'pine-vendor'
            if (id.includes('@luxalgo/vela/')) return 'vela-vendor'
            if (id.includes('@heroicons')) return 'icons-vendor'
            if (id.includes('lightweight-charts')) {
              return 'lightweight-charts-vendor'
            }
            if (
              id.includes('chart.js') ||
              id.includes('chartjs-adapter-date-fns') ||
              id.includes('chartjs-plugin-annotation') ||
              id.includes('date-fns')
            ) {
              return 'chartjs-vendor'
            }
            if (id.includes('echarts') || id.includes('vue-echarts')) {
              return 'echarts-vendor'
            }
            if (
              id.includes('vue') ||
              id.includes('vue-router') ||
              id.includes('pinia') ||
              id.includes('vue-i18n')
            ) {
              return 'vue-vendor'
            }
            // Let Rollup place other dependencies by actual usage instead of
            // attaching every optional dependency to an eagerly loaded chunk.
          }
        },
      },
    },
  }
  }
})
