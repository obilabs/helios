import path from 'path'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import { PRODUCT_DEFAULTS, themeAttributes, themeBootScript } from '@obilabs/ui-foundation'

// Shared ObiLabs theme: put Helios's default theme and mode on <html> and run
// the boot script in <head>, so the cached theme and mode paint before React
// loads (no flash of the wrong colours). Both come from the package.
const { theme: defaultTheme, mode: defaultMode } = PRODUCT_DEFAULTS.helios
function obilabsTheme(): Plugin {
  return {
    name: 'obilabs-theme',
    transformIndexHtml(html) {
      const attrs = Object.entries(themeAttributes(defaultTheme, defaultMode))
        .map(([k, v]) => `${k}="${v}"`)
        .join(' ')
      return html
        .replace('<html lang="en">', `<html lang="en" ${attrs}>`)
        .replace('<head>', `<head>
    <script>${themeBootScript({ defaultTheme, defaultMode })}</script>`)
    },
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), obilabsTheme()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  appType: 'spa', // Ensure SPA mode with history API fallback
  server: {
    port: 3000,
    host: true,
    open: false,
    proxy: {
      // Proxy API requests to the backend during development
      // Use 'backend' as target when running in Docker, 'localhost' otherwise
      '/api': {
        target: process.env.DOCKER_ENV ? 'http://backend:3001' : 'http://localhost:3001',
        changeOrigin: true,
        secure: false,
      },
      // Proxy asset proxy requests (/a/<id> only: a bare '/a' prefix also
      // matched /admin/* and /assets/*, sending the app's own pages away)
      '^/a/': {
        target: process.env.DOCKER_ENV ? 'http://backend:3001' : 'http://localhost:3001',
        changeOrigin: true,
        secure: false,
      },
      // Proxy health check
      '/health': {
        target: process.env.DOCKER_ENV ? 'http://backend:3001' : 'http://localhost:3001',
        changeOrigin: true,
        secure: false,
      },
      // Proxy Socket.IO
      '/socket.io': {
        target: process.env.DOCKER_ENV ? 'http://backend:3001' : 'http://localhost:3001',
        changeOrigin: true,
        secure: false,
        ws: true,
      },
    },
  },
  // Preview server config (for production build preview)
  preview: {
    port: 3000,
    host: true
  },
  build: {
    rollupOptions: {
      output: {
        // Function form (Rollup 4 / Vite 8 type-safe) — same vendor splitting
        manualChunks(id) {
          if (/[\\/]node_modules[\\/](react|react-dom|react-router|react-router-dom)[\\/]/.test(id)) return 'vendor-react'
          if (id.includes('node_modules/lucide-react')) return 'vendor-ui'
          if (id.includes('node_modules/html2canvas')) return 'vendor-charts'
        },
      }
    }
  }
})
