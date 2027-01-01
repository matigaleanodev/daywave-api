# Referencia de la API

[English](api.md)

## Rutas

API pública, de solo lectura y sin autenticación. Rutas explícitas, sin comodines. La operación editorial usa una API aparte con autorización IAM ([modelo editorial](editorial.es.md#api-protegida)).

| Método | Ruta                              | Descripción                                   |
| ------ | --------------------------------- | --------------------------------------------- |
| GET    | `/api/tracks/today`               | Canción de hoy en la zona solicitada          |
| GET    | `/api/tracks/:date`               | Canción de una fecha (`YYYY-MM-DD`)           |
| GET    | `/api/tracks/:date/spotify`       | Reproducción en Spotify de esa canción        |
| GET    | `/api/tracks/:date/cover-art`     | Disco de MusicBrainz de esa canción (su tapa) |
| GET    | `/api/tracks`                     | Historial, más reciente primero, con cursor   |
| GET    | `/api/extras`                     | Extraordinarias publicadas, con cursor        |
| GET    | `/api/extras/:date/:id`           | Una extraordinaria publicada                  |
| GET    | `/api/extras/:date/:id/spotify`   | Reproducción en Spotify de esa extraordinaria |
| GET    | `/api/extras/:date/:id/cover-art` | Disco de MusicBrainz de esa extraordinaria    |

Todas las rutas aceptan `timezone` (opcional): un nombre de zona IANA como `Europe/Madrid`. Sin él rige `UTC`. Define qué fechas ya son públicas para quien consulta: `today` es su fecha local y ni la consulta directa, ni el historial, ni un cursor devuelven una fecha posterior. Se rechazan con `INVALID_QUERY_PARAMETER` los desplazamientos como `+03:00`, las zonas desconocidas y el valor vacío.

Respuestas exitosas:

```jsonc
// GET /api/tracks/today, GET /api/tracks/:date
{ "data": { "date": "2027-01-01", "title": "...", "artist": "...", ... } }

// GET /api/tracks?limit=30&cursor=...
{ "data": [ ... ], "pagination": { "limit": 30, "nextCursor": "..." } } // nextCursor es null en la última página
```

Las canciones y extraordinarias solo llevan datos editoriales propios: ningún ID, URL ni portada de Spotify. El detalle publicado (`GET /api/tracks/:date`) incluye `descriptionEn` si la edición tiene nota editorial en inglés. Comparte el motivo de selección con `description`, la nota en español. La fecha conserva las mismas reglas de visibilidad. [Publicaciones en X](x-posts.es.md).

Las ediciones extraordinarias son canciones adicionales de una fecha, aparte de la diaria; las rutas `/api/tracks` nunca las incluyen. Cada una se vuelve pública en su instante absoluto (`publishAt`, ISO 8601 en UTC) para todos, así que estas rutas no usan `timezone`. Devuelven `{ date, id, publishAt, title, artist, album, releaseYear, description, descriptionEn }`, nunca el motivo de la solicitud ni otros datos administrativos. El listado se ordena por `publishAt`, más reciente primero. Una extraordinaria inexistente, futura o incompleta recibe el mismo `404 EXTRA_NOT_FOUND`.

`GET /api/tracks/:date/spotify` y `GET /api/extras/:date/:id/spotify` siguen las mismas reglas de visibilidad que el detalle (incluido `timezone` en las ordinarias) y responden el mismo `404` si la edición no es pública. Resuelven la pista en el momento desde los datos propios de la edición:

```jsonc
{ "data": { "spotifyTrackId": "...", "spotifyUrl": "https://open.spotify.com/track/..." } }
```

La respuesta lleva `Cache-Control: no-store`. Si no hay una coincidencia disponible y sin dudas, o Spotify no responde, la respuesta es `503 PLAYBACK_UNAVAILABLE` con un mensaje genérico; el cliente puede reintentar más tarde.

Daywave no guarda ningún dato que provenga de Spotify (IDs, URL, portadas, disponibilidad cruda ni respuestas de su API) en la base de datos, archivos ni logs; solo conserva sus propios veredictos (si la grabación identificada se pudo reproducir en el último control). En la API, la única copia es una caché en la memoria de cada instancia (`src/links/resolution-cache.ts`): una coincidencia disponible hasta 10 minutos y un veredicto negativo (sin coincidencia, no reproducible o ambiguo) hasta 2 minutos, nunca las fallas técnicas, y se pierde con la instancia. Son los plazos mínimos que siguen evitando una búsqueda en Spotify por cada vista, dentro de la caché temporal que permiten los Developer Terms de Spotify (IV.3(2)(a) y IV.3(1)(a)).

`GET /api/tracks/:date/cover-art` y `GET /api/extras/:date/:id/cover-art` siguen las mismas reglas de visibilidad y devuelven `{ "data": { "releaseGroupMbid": "..." } }`: el release group de MusicBrainz que eligió la regla de álbum y año del catálogo para la grabación de la edición, solo si su título coincide con el álbum de la edición (sin distinguir mayúsculas, acentos ni puntuación). La imagen es la tapa frontal de ese release group en Cover Art Archive. Sin disco confirmado la respuesta es `404 COVER_ART_NOT_FOUND`; una falla al leer el catálogo, `503 COVER_ART_UNAVAILABLE`. Nada viene de Spotify. La web usa la tapa en sus vistas previas de enlaces y el arte social la pone en la funda.

`limit` es un entero entre 1 y 100 (por defecto 30). `cursor` es un valor opaco: se pide la página siguiente con el `nextCursor` recibido.

Errores del handler, siempre con este formato:

```json
{
  "error": {
    "code": "TRACK_NOT_FOUND",
    "message": "No track published for 2027-01-01",
    "requestId": "..."
  }
}
```

| Código                    | HTTP | Cuándo                                             |
| ------------------------- | ---- | -------------------------------------------------- |
| `INVALID_DATE`            | 400  | `:date` no es una fecha de calendario válida       |
| `INVALID_QUERY_PARAMETER` | 400  | `limit`, `cursor` o `timezone` inválidos           |
| `INVALID_EXTRA_ID`        | 400  | `:id` no es un identificador de extraordinaria     |
| `TRACK_NOT_FOUND`         | 404  | No hay canción para esa fecha                      |
| `EXTRA_NOT_FOUND`         | 404  | No hay extraordinaria publicada con esa fecha e id |
| `ROUTE_NOT_FOUND`         | 404  | Ruta o método inexistente en el handler            |
| `INTERNAL_ERROR`          | 500  | Error inesperado (sin detalles internos)           |
| `PLAYBACK_UNAVAILABLE`    | 503  | La reproducción no se pudo resolver ahora          |

`TRACK_NOT_FOUND` también es la respuesta esperada para `today` antes del lanzamiento, para fechas futuras y en días cuya canción todavía no está publicada; los clientes la tratan como "todavía no hay canción", no como una falla.

API Gateway declara solo estas siete rutas `GET`, sin comodines. Cualquier otra ruta o método no llega a la Lambda: responde el propio API Gateway con `404` y `{"message":"Not Found"}`, sin el formato anterior. La excepción es un preflight de CORS (`OPTIONS` con `Origin` y `Access-Control-Request-Method`) cuando `CORS_ALLOWED_ORIGINS` tiene orígenes: API Gateway lo responde con los encabezados CORS configurados. `ROUTE_NOT_FOUND` solo aparece al invocar el handler directamente (por ejemplo, con `npm run invoke`).

Los tipos de los contratos están en `src/api/contracts.ts`. Las ediciones se administran con el [modelo editorial](editorial.es.md).

## Configuración

Ninguna variable contiene secretos. Las credenciales de Spotify viven en Parameter Store (SecureString, prefijo `/tracks365`) y solo las leen las Lambdas del backend. Los parámetros de OpenAI quedan solo para el rol del generador retirado, hasta el cambio de fundación que lo elimine; ver [DEPLOYMENT.es.md](../DEPLOYMENT.es.md).

| Variable (contexto CDK)                       | Default | Descripción                                                                                                         |
| --------------------------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------- |
| `CORS_ALLOWED_ORIGINS` (`corsAllowedOrigins`) | vacío   | Orígenes permitidos, separados por coma. Vacío = sin CORS. Se rechaza `*`; solo `https` (`http` para localhost)     |
| `PLAYLIST_SYNC_TIME_UTC`                      | `12:30` | Hora UTC de la sincronización de la playlist; debe ser 12:00 o posterior                                            |
| `PLAYLIST_SCHEDULE_ENABLED`                   | `false` | Habilita el schedule de la playlist                                                                                 |
| `USE_DEV_FIXTURES`                            | —       | Solo local: `true` sirve canciones ficticias en lugar de un repositorio vacío; se ignora si hay `TRACKS_TABLE_NAME` |
| `TRACKS_TABLE_NAME`                           | —       | La define el stack en cada Lambda; con ella se usa DynamoDB                                                         |

El contexto de CDK (`-c clave=valor`) tiene prioridad sobre las variables de entorno. Copiar `.env.example` a `.env` (ignorado por Git) para uso local.

## Desarrollo local y comandos

```bash
npm ci                 # instalar dependencias
npm run lint           # ESLint
npm run format         # Prettier (escribe); format:check solo verifica
npm run typecheck      # tsc --noEmit
npm test               # Vitest (tests unitarios, sin Docker)
npm run test:integration  # repositorio contra DynamoDB Local, ver TESTING.es.md
npm run build          # empaqueta cada Lambda en dist/ con esbuild
npm run synth          # build + cdk synth (sin lookups ni acceso a AWS)
npm run check          # lint + format:check + typecheck + test + synth
```

### Ejecución local

```bash
npm run invoke -- GET /api/tracks/today
npm run invoke -- GET "/api/tracks?limit=2"
npm run invoke -- GET /api/tracks/2027-02-30
npm run invoke -- GET /api/tracks/AAAA-MM-DD/spotify
```

Invoca el handler real con un evento de API Gateway v2 y datos ficticios, sin AWS ni servidor HTTP. Las rutas de reproducción usan un resolvedor simulado con un ID sintético: en local nunca se consulta Spotify. `--now=<instante ISO>` fija el reloj del handler (solo local).
