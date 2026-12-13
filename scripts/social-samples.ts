/**
 * Muestras locales de imágenes y textos para Instagram, Threads y Facebook, para revisión
 * editorial. No publica nada ni llama a Meta ni a Spotify.
 *
 *   node scripts/social-samples.ts <muestras.json> <carpeta de salida>
 *
 * `muestras.json` es una lista de `{ "name": "...", "edition": SocialEdition }` o
 * `{ "name": "...", "announcement": true }` (anuncio de prelanzamiento, solo imagen). Por cada
 * muestra escribe `<name>.jpg` y `<name>.txt` (texto por canal, texto alternativo y si la imagen
 * salió degradada).
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { socialArtInputOf } from '../src/social/art/edition-input.ts';
import { loadSocialArtRendererFromDisk } from '../src/social/art/resvg-renderer.ts';
import { SOCIAL_FONTS_DIR } from '../src/social/art/fonts.ts';
import { composeSocialAltText, composeSocialText } from '../src/social/text/captions.ts';
import { SOCIAL_CHANNELS, type SocialEdition } from '../src/social/types.ts';

type Sample = { name: string; edition: SocialEdition } | { name: string; announcement: true };

const [source, outDir] = process.argv.slice(2);
if (!source || !outDir) {
  console.error('Uso: node scripts/social-samples.ts <muestras.json> <carpeta de salida>');
  process.exit(1);
}

const samples = JSON.parse(readFileSync(source, 'utf8')) as Sample[];
const renderer = await loadSocialArtRendererFromDisk({
  wasmPath: 'node_modules/@resvg/resvg-wasm/index_bg.wasm',
  fontsDir: SOCIAL_FONTS_DIR,
});
mkdirSync(outDir, { recursive: true });

for (const sample of samples) {
  if (!/^[\w-]+$/.test(sample.name)) throw new Error(`Nombre de muestra inválido: ${sample.name}`);
  const image = renderer.render(
    'edition' in sample ? socialArtInputOf(sample.edition) : { kind: 'prelaunch' },
  );
  writeFileSync(join(outDir, `${sample.name}.jpg`), image.bytes);

  const report = [`# ${sample.name}`, ''];
  report.push(
    `Imagen: ${image.width}x${image.height} JPEG, ${Math.round(image.bytes.length / 1024)} KB`,
  );
  if (image.degraded)
    report.push(`Imagen degradada (${image.degraded}): sin título, artista ni álbum`);
  if ('edition' in sample) {
    report.push('', `## Texto alternativo`, '', composeSocialAltText(sample.edition));
    for (const channel of SOCIAL_CHANNELS) {
      const result = composeSocialText(channel, sample.edition);
      report.push('', `## ${channel}`, '');
      if (result.ok) {
        report.push(result.text, '', `(${[...result.text].length} caracteres)`);
      } else {
        report.push(`NO SE PUBLICA: ${result.reason}`);
        if ('text' in result) report.push('', result.text, '', `(${result.length} caracteres)`);
      }
    }
  }
  writeFileSync(join(outDir, `${sample.name}.txt`), `${report.join('\n')}\n`);
  console.log(`${sample.name}: ${image.degraded ?? 'ok'}`);
}
