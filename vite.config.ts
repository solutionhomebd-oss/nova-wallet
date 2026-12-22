import react from '@vitejs/plugin-react'
import tailwindcss from '@tailwindcss/vite'
import { defineConfig } from 'vite'

export default defineConfig({
  plugins: [react(), tailwindcss()],
  base: '/nova-wallet/',
  build: {
    rolldownOptions: {
      output: {
        // Stable vendor chunks: React/router change rarely, so repeat
        // visits keep them cached across app deploys; Firebase is only
        // reached via dynamic import (src/lib/firebase.ts), so its chunk
        // stays out of the initial download entirely.
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined
          if (/node_modules\/(react|react-dom|react-router|react-router-dom|scheduler)\//.test(id)) return 'vendor-react'
          if (id.includes('node_modules/@firebase/') || id.includes('node_modules/firebase/')) return 'vendor-firebase'
          return undefined
        },
      },
    },
  },
})
