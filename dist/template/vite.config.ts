import { defineConfig } from 'vite';
import { apiRoutes } from './dev/api-plugin.ts';

export default defineConfig({
  plugins: [apiRoutes()],
  // The client that signs orders is larger than Vite's limit of 500 kB. The page loads it only when someone connects an account.
  build: { chunkSizeWarningLimit: 1_000 },
});
