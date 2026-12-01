import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig(({ mode }) => ({
  // Keep unit tests deterministic even when a developer .env enables VITE_API_MODE=live.
  ...(mode === 'test' ? { envDir: '.vitest-no-env' } : {}),
  plugins: [react()],
  server: { port: 5173, strictPort: true },
  test: {
    environment: 'jsdom',
    include: ['src/**/*.test.{ts,tsx}'],
    restoreMocks: true,
    clearMocks: true,
  },
}));
