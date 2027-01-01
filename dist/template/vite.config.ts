import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import { apiRoutes } from './dev/api-plugin.ts';

/** In `npm run dev`, the code that trades gets the made-up account of dev/practice.ts. Nothing of that may ever be deployed. */
const practice: Plugin[] = [{
  name: 'practice',
  apply: 'serve',
  enforce: 'pre',
  resolveId: id => /(^|\/)signing-client(\.ts)?$/.test(id) ? path.join(import.meta.dirname, 'dev/practice.ts') : undefined,
}, {
  name: 'no-practice-in-a-build',
  apply: 'build',
  renderChunk(code) { if (code.includes('flowstack-practice-never-deploy')) this.error('The app contains dev/practice.ts, whose orders are not real. Import nothing from dev/ in src/.'); },
}];

export default defineConfig({
  plugins: [practice, apiRoutes()],
  // The client that signs orders is larger than Vite's limit of 500 kB. The page loads it only when someone connects an account.
  build: { chunkSizeWarningLimit: 1_000 },
});
