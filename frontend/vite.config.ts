import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import { fileURLToPath, URL } from 'node:url'

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '')
  const rawTarget = (
    process.env.VITE_API_TARGET ||
    env.VITE_API_TARGET ||
    env.VITE_API_URL ||
    'http://127.0.0.1:8001'
  ).replace(/\/+$/, '')
  // Connect over IPv4 loopback because uvicorn binds 127.0.0.1 while Node often resolves localhost to ::1.
  const apiTarget = rawTarget.replace(/^(https?:\/\/)localhost(?=[:/]|$)/i, '$1127.0.0.1')

  return {
    plugins: [react()],
    resolve: {
      alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) },
    },
    server: {
      host: true,
      port: 5173,
      open: process.env.VITE_NO_OPEN !== '1',
      proxy: {
        '/ws/live': {
          target: apiTarget,
          ws: true,
          changeOrigin: true,
        },
        '/api/live': {
          target: apiTarget,
          changeOrigin: true,
        },
      },
    },
  }
})
