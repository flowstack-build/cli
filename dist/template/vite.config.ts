import { defineConfig } from 'vite';
import { apiRoutes } from './dev/api-plugin.ts';

export default defineConfig({
  plugins: [apiRoutes()],
});
