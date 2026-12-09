/// <reference types="vitest/config" />
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { configDefaults } from 'vitest/config'
import { readFileSync } from 'node:fs'
import { execSync } from 'node:child_process'

// The publish workflow writes the short SHA to version.txt, because the
// docker build has no .git to ask.
function gitSha(): string {
  try {
    return readFileSync('./version.txt', 'utf8').trim();
  } catch {
    // no version.txt, fall through to git
  }
  try {
    return execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  } catch {
    return 'dev';
  }
}

const { version } = JSON.parse(readFileSync('./package.json', 'utf8'));

// https://vitejs.dev/config/
export default defineConfig({
  base: './',
  plugins: [react()],
  server: {
    port: 5174,
    // /api goes to a local backend on :8080 (see backend/README.md);
    // in the cluster Traefik routes /api/ on the same host to it
    proxy: { '/api': 'http://localhost:8080' },
  },
  test: {
    // backend/ is its own package with its own dependencies and test run
    exclude: [...configDefaults.exclude, 'backend/**'],
  },
  define: {
    __APP_VERSION__: JSON.stringify(`${version} (${gitSha()})`),
  },
})
