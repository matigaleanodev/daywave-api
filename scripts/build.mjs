// Empaqueta cada Lambda en un único index.mjs dentro de dist/<función>/.
import { rm } from 'node:fs/promises';
import { build } from 'esbuild';

await rm('dist', { recursive: true, force: true });

const options = {
  outdir: 'dist',
  outExtension: { '.js': '.mjs' },
  bundle: true,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  minify: true,
  sourcemap: true,
  legalComments: 'none',
  metafile: true,
  logLevel: 'warning',
};

const results = await Promise.all([
  build({
    ...options,
    entryPoints: {
      'api/index': 'src/api/handler.ts',
      'generate-daily-track/index': 'src/jobs/generate-daily-track-handler.ts',
      'sync-playlist/index': 'src/jobs/sync-playlist-handler.ts',
      'x-post/index': 'src/jobs/x-post-handler.ts',
      'admin/index': 'src/jobs/admin-handler.ts',
      'editorial/index': 'src/jobs/editorial-handler.ts',
    },
    // El runtime de Lambda ya incluye el SDK v3.
    external: ['@aws-sdk/*'],
  }),
  build({
    ...options,
    entryPoints: { 'social/index': 'src/jobs/social-handler.ts' },
    // S3 y el firmador de URLs van empaquetados con la versión fijada en package.json: la
    // distribución no depende de qué paquetes del SDK trae el runtime. El resto lo trae Lambda.
    external: ['@aws-sdk/client-dynamodb', '@aws-sdk/lib-dynamodb', '@aws-sdk/client-ssm'],
  }),
]);

for (const result of results) {
  for (const [file, info] of Object.entries(result.metafile.outputs)) {
    if (file.endsWith('.mjs')) {
      console.log(`${file}  ${(info.bytes / 1024).toFixed(1)} KiB`);
    }
  }
}
