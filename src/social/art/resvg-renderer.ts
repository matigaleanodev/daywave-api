/**
 * Adaptador del arte social: resvg en WebAssembly (sin binarios nativos ni fuentes del sistema)
 * para rasterizar el SVG y jpeg-js para codificarlo, porque Instagram solo publica JPEG.
 * La Lambda empaqueta `index_bg.wasm` y las fuentes de `assets/social/fonts`.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { initWasm, Resvg } from '@resvg/resvg-wasm';
import jpeg from 'jpeg-js';
import { escapeXml } from './brand.ts';
import { composeSocialArt, type ArtTools } from './compose.ts';
import { cmapCoverage, CJK_FAMILY, CJK_FILE, FONT_FILES } from './fonts.ts';
import type { MeasureText } from './layout.ts';
import {
  SOCIAL_ART_HEIGHT,
  SOCIAL_ART_WIDTH,
  type SocialArtImage,
  type SocialArtInput,
  type SocialArtRenderer,
} from './types.ts';

/** Calidad JPEG: el arte es plano y tipográfico; 90 deja el texto limpio y pesa unos cientos de KB. */
const JPEG_QUALITY = 90;

export interface SocialArtAssets {
  /** Contenido de `@resvg/resvg-wasm/index_bg.wasm`. */
  wasm: Uint8Array;
  fonts: Record<(typeof FONT_FILES)[number], Uint8Array>;
  cjk: Uint8Array;
}

// initWasm solo puede ejecutarse una vez por proceso.
let wasmReady: Promise<void> | undefined;

export async function loadSocialArtRenderer(assets: SocialArtAssets): Promise<SocialArtRenderer> {
  wasmReady ??= initWasm(assets.wasm);
  await wasmReady;

  const fontBuffers = [...FONT_FILES.map((family) => assets.fonts[family]), assets.cjk];
  const fallbackCoverage = cmapCoverage(assets.cjk);
  const coverage = new Map(
    FONT_FILES.map((family) => [family, cmapCoverage(assets.fonts[family])]),
  );
  const options = { font: { fontBuffers, loadSystemFonts: false, defaultFontFamily: 'SS400' } };

  const widths = new Map<string, number>();
  const measure: MeasureText = (text, family, size, letterSpacing = 0) => {
    const key = `${family}|${size}|${letterSpacing}|${text}`;
    const cached = widths.get(key);
    if (cached !== undefined) return cached;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="8000" height="600"><text x="0" y="300" font-family="${family === CJK_FAMILY ? CJK_FAMILY : `${family}, ${CJK_FAMILY}`}" font-size="${size}" letter-spacing="${letterSpacing}">${escapeXml(text)}</text></svg>`;
    const resvg = new Resvg(svg, options);
    const box = resvg.getBBox();
    resvg.free();
    const width = box ? box.x + box.width : 0;
    if (widths.size > 5000) widths.clear();
    widths.set(key, width);
    return width;
  };
  const covers = (text: string, family: Parameters<MeasureText>[1]) => {
    const glyphs = family === CJK_FAMILY ? fallbackCoverage : coverage.get(family)!;
    for (const char of text) {
      if (/\s/u.test(char)) continue;
      const code = char.codePointAt(0)!;
      if (!glyphs.has(code) && !fallbackCoverage.has(code)) return false;
    }
    return true;
  };
  const tools: ArtTools = { measure, covers };

  return {
    render(input: SocialArtInput): SocialArtImage {
      const art = composeSocialArt(input, tools);
      const resvg = new Resvg(art.svg, {
        ...options,
        fitTo: { mode: 'width', value: SOCIAL_ART_WIDTH },
        shapeRendering: 2,
        textRendering: 2,
      });
      const rendered = resvg.render();
      const { width, height } = rendered;
      const pixels = rendered.pixels;
      rendered.free();
      resvg.free();
      if (width !== SOCIAL_ART_WIDTH || height !== SOCIAL_ART_HEIGHT) {
        throw new Error(`El arte social salió de ${width} × ${height}`);
      }
      const encoded = jpeg.encode(
        { data: Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength), width, height },
        JPEG_QUALITY,
      );
      return {
        bytes: new Uint8Array(
          encoded.data.buffer,
          encoded.data.byteOffset,
          encoded.data.byteLength,
        ),
        contentType: 'image/jpeg',
        width,
        height,
        ...(art.degraded ? { degraded: art.degraded } : {}),
      };
    },
  };
}

/** Carga el WASM y las fuentes desde disco: en la Lambda, desde su propio paquete. */
export async function loadSocialArtRendererFromDisk(paths: {
  wasmPath: string;
  fontsDir: string;
}): Promise<SocialArtRenderer> {
  const [wasm, cjk, ...fonts] = await Promise.all([
    readFile(paths.wasmPath),
    readFile(join(paths.fontsDir, CJK_FILE)),
    ...FONT_FILES.map((family) => readFile(join(paths.fontsDir, `${family}.ttf`))),
  ]);
  const byFamily = {} as SocialArtAssets['fonts'];
  FONT_FILES.forEach((family, i) => {
    byFamily[family] = fonts[i]!;
  });
  return loadSocialArtRenderer({ wasm: wasm!, fonts: byFamily, cjk: cjk! });
}
