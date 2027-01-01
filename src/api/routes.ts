import type { Route } from '@middy/http-router';
import type { APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2 } from 'aws-lambda';
import { spotifyTrackUrl, verdictOf } from '../links/playback.ts';
import { addDays, getLocalDate, isIsoDate, type IsoDate } from '../shared/dates.ts';
import { findIncompleteFields } from '../tracks/completeness.ts';
import { isPublishedDate, PUBLICATION_START_DATE } from '../tracks/publication.ts';
import type { TrackRepository } from '../tracks/repository.ts';
import type { DailyTrack } from '../tracks/types.ts';
import type { CoverArtSource, CoverArtTarget } from './cover-art.ts';
import {
  toPublicTrack,
  type CoverArtResponse,
  type ExtraListResponse,
  type ExtraResponse,
  type PlaybackResponse,
  type TrackListResponse,
  type TrackResponse,
} from './contracts.ts';
import {
  ApiError,
  coverArtNotFound,
  coverArtUnavailable,
  extraNotFound,
  invalidDate,
  invalidExtraId,
  invalidQueryParameter,
  playbackUnavailable,
  trackNotFound,
} from './errors.ts';
import {
  compareExtras,
  decodeExtraCursor,
  encodeExtraCursor,
  EXTRA_ID,
  extraKey,
  isBefore,
  isVisibleExtra,
  toPublicExtra,
  type ExtraProjection,
  type ExtraSource,
} from './extras.ts';
import { jsonResponse, NO_STORE } from './http.ts';
import { encodeCursor, parseLimit, parseListQuery } from './pagination.ts';
import type { PlaybackSource, PlaybackTarget } from './playback.ts';
import type { PublicRoute } from './route-table.ts';
import { parseTimeZone } from './timezone.ts';

export interface ApiDependencies {
  repository: TrackRepository;
  /** Extraordinarias aprobadas (partición `EXTRA`); sin fuente, no hay ninguna publicada. */
  extras?: ExtraSource;
  /** Reproducción bajo demanda; sin fuente (local sin simulación), las rutas `/spotify` dan 503. */
  playback?: PlaybackSource;
  /** Tapa del disco (MusicBrainz); sin fuente, las rutas `/cover-art` dan 404. */
  coverArt?: CoverArtSource;
  now: () => Date;
  /** Primera fecha pública; solo se cambia en entornos locales con datos de desarrollo. */
  publicationStartDate?: IsoDate;
}

/**
 * Páginas del repositorio que se recorren como máximo para completar una página pública cuando
 * hay registros incompletos intercalados. Acota el costo; si se agota, la página sale más corta
 * pero con un cursor válido que sigue avanzando, así que nunca hay bucles ni saltos.
 */
const MAX_SCAN_PAGES = 10;
/** Filas por lectura al buscar publicables: una racha de incompletas no vacía la página. */
const SCAN_PAGE_SIZE = 50;

/** Solo una canción completa puede ser pública; una incompleta equivale a "todavía no disponible". */
const isPublishable = (track: DailyTrack) => findIncompleteFields(track).length === 0;

type ApiRoute = Route<APIGatewayProxyEventV2, APIGatewayProxyStructuredResultV2> & {
  path: PublicRoute;
};

/** Rutas explícitas; deben coincidir con las declaradas en API Gateway (infra). */
export function createRoutes({
  repository,
  extras,
  playback,
  coverArt,
  now,
  publicationStartDate = PUBLICATION_START_DATE,
}: ApiDependencies): ApiRoute[] {
  const visibleTrack = async (date: string, today: IsoDate): Promise<DailyTrack> => {
    // Futuras (en la zona del visitante) o previas al lanzamiento: mismo 404 que una fecha sin
    // canción, sin consultar la tabla.
    if (!isPublishedDate(date, today, publicationStartDate)) {
      throw trackNotFound(date);
    }
    const track = await repository.getByDate(date);
    // Sin canción o incompleta: el mismo 404, sin revelar que existe un registro en preparación.
    if (!track || !isPublishable(track)) {
      throw trackNotFound(date);
    }
    return track;
  };

  const respondWithTrack = async (
    date: string,
    today: IsoDate,
  ): Promise<APIGatewayProxyStructuredResultV2> => {
    const body: TrackResponse = { data: toPublicTrack(await visibleTrack(date, today)) };
    return jsonResponse(200, body);
  };

  /** Fecha del detalle, validada, y "hoy" en la zona del visitante. */
  const trackDateOf = (event: APIGatewayProxyEventV2) => {
    const date = event.pathParameters?.date;
    if (date === undefined || !isIsoDate(date)) {
      throw invalidDate();
    }
    const timeZone = parseTimeZone(event.queryStringParameters);
    return { date, today: getLocalDate(now(), timeZone) };
  };

  const visibleExtra = async (event: APIGatewayProxyEventV2): Promise<ExtraProjection> => {
    const date = event.pathParameters?.date;
    const id = event.pathParameters?.id;
    if (date === undefined || !isIsoDate(date)) throw invalidDate();
    if (id === undefined || !EXTRA_ID.test(id)) throw invalidExtraId();
    const extra = extras ? await extras.get(date, id) : null;
    // Inexistente, futura, previa al lanzamiento o incompleta: el mismo 404.
    if (
      !extra ||
      extra.date !== date ||
      extra.id !== id ||
      !isVisibleExtra(extra, now(), publicationStartDate)
    ) {
      throw extraNotFound(date, id);
    }
    return extra;
  };

  /**
   * Resuelve en el momento con datos propios y responde sin caché compartida. Cualquier resultado
   * que no sea una coincidencia disponible es el mismo 503 genérico; el veredicto propio se
   * registra sin fecha, IDs ni datos del proveedor.
   */
  const respondWithPlayback = async (
    target: PlaybackTarget,
  ): Promise<APIGatewayProxyStructuredResultV2> => {
    const resolution = playback ? await playback.resolve(target) : null;
    if (resolution?.kind !== 'available') {
      console.warn(
        JSON.stringify({
          event: 'playback-unavailable',
          verdict: resolution ? verdictOf(resolution) : 'unresolvable',
        }),
      );
      throw playbackUnavailable();
    }
    const body: PlaybackResponse = {
      data: {
        spotifyTrackId: resolution.trackId,
        spotifyUrl: spotifyTrackUrl(resolution.trackId),
      },
    };
    return jsonResponse(200, body, NO_STORE);
  };

  /**
   * Las rutas `/spotify` responden 400/404 como el detalle; cualquier otra falla (lectura de la
   * tabla o del catálogo) es el mismo 503 genérico, no un 500. Solo se registra el tipo de error.
   */
  const playbackRoute =
    (handle: (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyStructuredResultV2>) =>
    async (event: APIGatewayProxyEventV2): Promise<APIGatewayProxyStructuredResultV2> => {
      try {
        return await handle(event);
      } catch (error) {
        if (error instanceof ApiError) throw error;
        console.error(
          JSON.stringify({
            event: 'playback-failed',
            name: error instanceof Error ? error.name : typeof error,
          }),
        );
        throw playbackUnavailable();
      }
    };

  /**
   * Solo el MBID del disco de una edición ya visible, con la misma visibilidad que el detalle. Sin
   * disco confirmado, 404; si falla la lectura del catálogo, 503 genérico. El dato es propio y
   * estable, pero la visibilidad depende de la zona: la respuesta tampoco se comparte.
   */
  const respondWithCoverArt = async (
    target: CoverArtTarget,
  ): Promise<APIGatewayProxyStructuredResultV2> => {
    let releaseGroupMbid: string | null;
    try {
      releaseGroupMbid = coverArt ? await coverArt.releaseGroupOf(target) : null;
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'cover-art-failed',
          name: error instanceof Error ? error.name : typeof error,
        }),
      );
      throw coverArtUnavailable();
    }
    if (!releaseGroupMbid) throw coverArtNotFound();
    const body: CoverArtResponse = { data: { releaseGroupMbid } };
    return jsonResponse(200, body);
  };

  return [
    {
      method: 'GET',
      path: '/api/tracks/today',
      handler: (event: APIGatewayProxyEventV2) => {
        const today = getLocalDate(now(), parseTimeZone(event.queryStringParameters));
        return respondWithTrack(today, today);
      },
    },
    {
      method: 'GET',
      path: '/api/tracks/{date}',
      handler: (event: APIGatewayProxyEventV2) => {
        const { date, today } = trackDateOf(event);
        return respondWithTrack(date, today);
      },
    },
    {
      method: 'GET',
      path: '/api/tracks/{date}/spotify',
      handler: playbackRoute(async (event) => {
        const { date, today } = trackDateOf(event);
        const { workId, recordingId } = await visibleTrack(date, today);
        return respondWithPlayback({ workId, recordingId });
      }),
    },
    {
      method: 'GET',
      path: '/api/tracks/{date}/cover-art',
      handler: async (event: APIGatewayProxyEventV2) => {
        const { date, today } = trackDateOf(event);
        const { workId, recordingId, album } = await visibleTrack(date, today);
        return respondWithCoverArt({ workId, recordingId, album });
      },
    },
    {
      method: 'GET',
      path: '/api/tracks',
      handler: async (event: APIGatewayProxyEventV2) => {
        const { limit, before } = parseListQuery(event.queryStringParameters);
        const timeZone = parseTimeZone(event.queryStringParameters);
        // `before` es exclusivo: el tope es mañana local (hoy incluido) aunque el cursor sea mayor.
        const tomorrow = addDays(getLocalDate(now(), timeZone), 1);
        let cursor: IsoDate = before !== undefined && before < tomorrow ? before : tomorrow;
        let items: DailyTrack[] = [];
        let more = true;
        for (
          let scanned = 0;
          scanned < MAX_SCAN_PAGES && items.length <= limit && more;
          scanned += 1
        ) {
          const page = await repository.list({ limit: SCAN_PAGE_SIZE, before: cursor });
          const last = page.items.at(-1);
          if (last === undefined) {
            more = false;
            break;
          }
          // Orden descendente: al aparecer una fecha previa al lanzamiento, el resto también lo es.
          const inRange = page.items.filter((track) => track.date >= publicationStartDate);
          items = items.concat(inRange.filter(isPublishable));
          more =
            page.hasMore &&
            inRange.length === page.items.length &&
            last.date > publicationStartDate;
          cursor = last.date;
        }
        // Se entrega como máximo `limit`; el cursor es la última fecha entregada si se recortó, o la
        // última revisada si no (así las incompletas descartadas no se vuelven a recorrer).
        if (items.length > limit) {
          items = items.slice(0, limit);
          more = true;
          cursor = (items.at(-1) as DailyTrack).date;
        }
        const body: TrackListResponse = {
          data: items.map(toPublicTrack),
          pagination: {
            limit,
            nextCursor: more ? encodeCursor(cursor) : null,
          },
        };
        return jsonResponse(200, body);
      },
    },
    {
      method: 'GET',
      path: '/api/extras',
      handler: async (event: APIGatewayProxyEventV2) => {
        const params = event.queryStringParameters;
        const limit = parseLimit(params);
        const rawCursor = params?.cursor;
        const cursor = rawCursor === undefined ? undefined : decodeExtraCursor(rawCursor);
        if (cursor === null) throw invalidQueryParameter('cursor', 'is not a valid cursor');
        // Volumen chico (decenas por año): se lee la partición y se ordena en memoria. El cursor
        // solo acota hacia atrás; nunca habilita una extraordinaria que todavía no se publicó.
        const instant = now();
        const visible = (extras ? await extras.list() : [])
          .filter((item) => isVisibleExtra(item, instant, publicationStartDate))
          .filter((item) => cursor === undefined || isBefore(item, cursor))
          .sort(compareExtras);
        const page = visible.slice(0, limit);
        const last = page.at(-1);
        const body: ExtraListResponse = {
          data: page.map(toPublicExtra),
          pagination: {
            limit,
            nextCursor:
              visible.length > limit && last
                ? encodeExtraCursor({
                    publishAt: toPublicExtra(last).publishAt,
                    key: extraKey(last),
                  })
                : null,
          },
        };
        return jsonResponse(200, body);
      },
    },
    {
      method: 'GET',
      path: '/api/extras/{date}/{id}',
      handler: async (event: APIGatewayProxyEventV2) => {
        const body: ExtraResponse = { data: toPublicExtra(await visibleExtra(event)) };
        return jsonResponse(200, body);
      },
    },
    {
      method: 'GET',
      path: '/api/extras/{date}/{id}/spotify',
      handler: playbackRoute(async (event) => {
        const { workId, recordingId } = await visibleExtra(event);
        return respondWithPlayback({ workId, recordingId });
      }),
    },
    {
      method: 'GET',
      path: '/api/extras/{date}/{id}/cover-art',
      handler: async (event: APIGatewayProxyEventV2) => {
        const { workId, recordingId, album } = await visibleExtra(event);
        return respondWithCoverArt({ workId, recordingId, album });
      },
    },
  ];
}
