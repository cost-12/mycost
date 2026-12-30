import { execSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sentryVitePlugin } from '@sentry/bundler-plugins/vite';
import { defineConfig, loadEnv, type Plugin } from 'vite';

const rootDir = dirname(fileURLToPath(import.meta.url));

const WRAPPER_META_FILES = new Set([
  'package.json',
  'package-lock.json',
  'bun.lock',
  'bun.lockb',
  'tsconfig.json',
  'tsconfig.worker.json',
  'metadata.json',
  'vite.config.ts',
  'vite.config.mjs',
  'wrangler.jsonc',
  'wrangler.toml',
  'README.md',
]);

const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  'build',
  '.git',
  '.aistudio',
  '.build-outputs',
  'public',
  'worker',
  'migrations',
  'tests',
]);

function discoverHtmlInputs(
  dir: string,
  baseDir: string = dir,
  inputs: Record<string, string> = {}
): Record<string, string> {
  for (const entry of readdirSync(dir)) {
    if (SKIP_DIRS.has(entry) || entry.startsWith('.')) continue;
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      discoverHtmlInputs(full, baseDir, inputs);
    } else if (entry.endsWith('.html')) {
      const rel = relative(baseDir, full).replace(/\\/g, '/');
      const key =
        rel === 'index.html'
          ? 'main'
          : rel.replace(/\.html$/, '').replace(/[^a-zA-Z0-9_]/g, '_');
      inputs[key] = full;
    }
  }
  return inputs;
}

interface ImportmapTable {
  exact: Map<string, string>;
  prefixes: Array<[string, string]>;
}

function parseImportmaps(htmlInputs: Record<string, string>): ImportmapTable {
  const exact = new Map<string, string>();
  const prefixes: Array<[string, string]> = [];
  const re = /<script\b[^>]*\btype\s*=\s*['"]importmap['"][^>]*>([\s\S]*?)<\/script>/gi;
  for (const file of Object.values(htmlInputs)) {
    try {
      const html = readFileSync(file, 'utf-8');
      let match: RegExpExecArray | null;
      while ((match = re.exec(html)) !== null) {
        const parsed = JSON.parse(match[1]);
        const imports = parsed && typeof parsed.imports === 'object' ? parsed.imports : {};
        for (const [key, val] of Object.entries(imports)) {
          if (typeof val !== 'string') continue;
          if (key.endsWith('/')) {
            prefixes.push([key, val]);
          } else {
            exact.set(key, val);
          }
        }
      }
    } catch {
      // Ignore malformed importmap blocks.
    }
  }
  return { exact, prefixes };
}

function resolveImportmapSpecifier(id: string, table: ImportmapTable): string | null {
  if (table.exact.has(id)) {
    return table.exact.get(id) ?? null;
  }
  for (const [prefix, targetPrefix] of table.prefixes) {
    if (id.startsWith(prefix)) {
      return targetPrefix + id.slice(prefix.length);
    }
  }
  return null;
}

function hoistImportmapsFirst(html: string): string {
  const importmapRe = /<script\b[^>]*\btype\s*=\s*['"]importmap['"][^>]*>[\s\S]*?<\/script>/gi;
  const blocks: string[] = [];
  const stripped = html.replace(importmapRe, (m) => {
    blocks.push(m);
    return '';
  });
  if (blocks.length === 0) return html;
  const headMatch = /<head\b[^>]*>/i.exec(stripped);
  if (!headMatch) {
    return blocks.join('\n') + '\n' + stripped;
  }
  const insertPos = headMatch.index + headMatch[0].length;
  return (
    stripped.slice(0, insertPos) +
    '\n  ' +
    blocks.join('\n  ') +
    stripped.slice(insertPos)
  );
}

function aisSyncStaticAndImportmapPlugin(table: ImportmapTable): Plugin {
  return {
    name: 'ais-sync-static-and-importmap',
    enforce: 'pre',
    resolveId(id: string) {
      const mapped = resolveImportmapSpecifier(id, table);
      if (!mapped) return null;
      if (
        mapped.startsWith('http://') ||
        mapped.startsWith('https://') ||
        mapped.startsWith('//') ||
        mapped.startsWith('data:')
      ) {
        return { id: mapped, external: true };
      }
      return { id, external: true };
    },
    transformIndexHtml: {
      order: 'post',
      handler(html: string) {
        return hoistImportmapsFirst(html);
      },
    },
    closeBundle() {
      const outDir = resolve(rootDir, 'dist');
      function walk(dir: string): void {
        for (const entry of readdirSync(dir)) {
          if (SKIP_DIRS.has(entry) || WRAPPER_META_FILES.has(entry) || entry.startsWith('.')) {
            continue;
          }
          const full = join(dir, entry);
          const st = statSync(full);
          if (st.isDirectory()) {
            walk(full);
          } else if (
            !entry.endsWith('.html') &&
            !entry.endsWith('.ts') &&
            !entry.endsWith('.tsx')
          ) {
            const rel = relative(rootDir, full);
            const dest = join(outDir, rel);
            if (!existsSync(dest)) {
              mkdirSync(dirname(dest), { recursive: true });
              cpSync(full, dest);
            }
          }
        }
      }
      walk(rootDir);
    },
  };
}

const htmlInputs = discoverHtmlInputs(rootDir);
const importmapTable = parseImportmaps(htmlInputs);

function resolveFrontendRelease(): string {
  if (process.env.SENTRY_RELEASE?.trim()) return process.env.SENTRY_RELEASE.trim();
  if (process.env.VITE_SENTRY_RELEASE?.trim()) return process.env.VITE_SENTRY_RELEASE.trim();
  try {
    const sha = execSync('git rev-parse --short HEAD', { cwd: rootDir, encoding: 'utf8' }).trim();
    if (sha) return `mycost-frontend@${sha}`;
  } catch {
    // Fallback when building outside a git checkout.
  }
  return '';
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, rootDir, '');
  const sentryAuthToken = (process.env.SENTRY_AUTH_TOKEN || env.SENTRY_AUTH_TOKEN || '').trim();
  const sentryRelease = resolveFrontendRelease();

  return {
    appType: 'mpa',
    base: './',
    define: {
      __SENTRY_RELEASE__: JSON.stringify(sentryRelease),
    },
    plugins: [
      aisSyncStaticAndImportmapPlugin(importmapTable),
      // Put Sentry Vite plugin last: automatically generates hidden source maps,
      // injects Debug IDs, uploads to cost-12/mycost-frontend, and removes .map files
      // from dist/ whenever SENTRY_AUTH_TOKEN is configured.
      ...(sentryAuthToken
        ? [
            sentryVitePlugin({
              org: 'cost-12',
              project: 'mycost-frontend',
              authToken: sentryAuthToken,
              release: sentryRelease ? { name: sentryRelease } : undefined,
            }),
          ]
        : []),
    ],
    optimizeDeps: {
      noDiscovery: true,
      include: ['@sentry/browser'],
    },
    server: {
      port: 3000,
      host: '0.0.0.0',
    },
    build: {
      assetsInlineLimit: 0,
      rollupOptions: {
        input: htmlInputs,
        external: (id: string) => resolveImportmapSpecifier(id, importmapTable) !== null,
      },
    },
  };
});
