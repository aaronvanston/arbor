import { build } from 'vite';
import { fileURLToPath } from 'node:url';

// A separate, self-contained program for the app's JavaScriptCore context. No browser,
// DOM renderer, network loader or chunks fetched on demand. Never loaded by the page.
export async function monitorProgram() {
  const source = (name) => fileURLToPath(new URL(`../src/monitors/${name}`, import.meta.url));
  const result = await build({
    configFile: false,
    logLevel: 'error',
    esbuild: { jsx: 'automatic', jsxImportSource: 'preact' },
    resolve: {
      alias: [
        { find: /^react$/, replacement: 'preact/compat' },
        { find: /^@tauri-apps\/(?:api\/(?:event|core)|plugin-notification)$/, replacement: source('host.ts') },
        { find: /^(?:.*\/)?extraModelAccessToast$/, replacement: source('access.ts') },
      ],
    },
    build: {
      target: 'es2020', write: false, minify: true, modulePreload: false,
      lib: { entry: source('worker.tsx'), formats: ['iife'], name: 'arborMonitors' },
      rollupOptions: { output: { inlineDynamicImports: true } },
    },
  });
  const [script] = (Array.isArray(result) ? result[0] : result).output;
  if (script.type !== 'chunk' || script.imports.length || script.dynamicImports.length) throw new Error('The monitor program must be self-contained');
  return script.code;
}

export function monitorAsset() {
  return {
    name: 'arbor-monitors', apply: 'build',
    async generateBundle() {
      this.emitFile({ type: 'asset', fileName: 'monitors.js', source: await monitorProgram() });
    },
  };
}

// The native integration test runs this very build in the system engine, without an app or a window.
if (import.meta.main) await Bun.write('src-tauri/target/test-monitors.js', await monitorProgram());
