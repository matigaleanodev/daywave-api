# Catálogo musical canónico

[English](catalog.md)

Identifica canciones por título y artista con MusicBrainz, ListenBrainz y Wikidata, con la procedencia de cada dato. No depende de Spotify, de la selección editorial ni de la publicación (`src/catalog`).

## Modelo

| Entidad    | Partición | Contenido                                                                           |
| ---------- | --------- | ----------------------------------------------------------------------------------- |
| Obra       | `WORK`    | Título, créditos, grabaciones, álbum y año, género, reconocimiento, casos a revisar |
| Artista    | `CATART`  | Nombre, MBID y relaciones                                                           |
| Referencia | `XREF`    | MBID, ISRC, título o nombre hacia la obra o el artista                              |

Los identificadores propios no cambian al enlazar la obra, corregir o enriquecer. Sin obra en MusicBrainz la identidad es provisional. Un dato ausente queda vacío; una diferencia queda como caso a revisar; un fallo técnico no se guarda ni reemplaza lo que había.

Álbum y año salen de una regla sobre los lanzamientos oficiales (sin recopilatorios, vivos, remixes ni demos). Un dato editorial o una corrección mandan sobre la regla.

Álbum, año y confianza describen la grabación elegida. El primer sencillo, la fecha de Wikidata o una grabación anterior quedan como datos aparte.

## Casos y confianza

Cada caso es una falta de datos de identificación, una discrepancia o un dato informativo; lo informativo no bloquea, y la falta de Wikidata, ListenBrainz o género tampoco. La confianza se da por separado para obra, grabación, álbum, año y reconocimiento.

Un MBID de grabación editorial es una pista: se descarta si es otra canción, otro artista, otra versión (vivo, mezcla, extendida) o solo tiene publicaciones no oficiales o de terceros. La duración no descarta.

Las escuchas de ListenBrainz son por grabación. La cifra del título suma las grabaciones encontradas del mismo artista y el puesto usa la más escuchada; no hay una cifra por obra.

## Enlaces de Spotify

Van aparte del catálogo (`src/links`) y se resuelven bajo demanda (cero persistencia de Spotify). El archivo local `spotify-links.json` guarda solo el resultado propio de cada grabación: veredicto (`verified`, `review`, `not-found`, `error`), método, motivos y fecha, nunca IDs ni URL de pistas; un archivo anterior se lee ignorándolos y, si se reescribe, sale sin ellos. Se busca por ISRC y después por título y artista; otra versión, otra duración o una pista no reproducible quedan a revisar. El `link` editorial registra la identificación (`verified`, o `accepted` con motivos tolerados).

## Uso

```bash
export DAYWAVE_CONTACT=<mail o URL>      # MusicBrainz exige identificarse
export LISTENBRAINZ_TOKEN=<token>        # opcional; sin él falta el ranking por artista
node scripts/catalog.ts help
node scripts/catalog.ts add --title="..." --artist="..." --write
node scripts/catalog.ts import resolve --file=programacion.json --spotify --write
node scripts/catalog.ts import report --out=informe.md
```

Solo trabaja en local: un archivo en `.tmp/catalog/` o DynamoDB Local (`--dynamodb-endpoint`, loopback). Sin `--write` no guarda. `--spotify` necesita `SPOTIFY_CLIENT_ID` y `SPOTIFY_CLIENT_SECRET`, o `AWS_PROFILE` para leerlos de Parameter Store.

Las fuentes se consultan de a un pedido por segundo, con reintentos acotados y caché en disco, así que una importación interrumpida se puede reanudar. Si un proveedor responde con un bloqueo, no se insiste.

## API protegida

La API admin (IAM) escribe el catálogo canónico con las mismas reglas que la CLI local. Cada escritura lleva `requestId`, `reason` y admite `dryRun`; queda en el historial editorial con el principal autenticado, en la misma transacción que el cambio, y repetirla devuelve el resultado guardado.

| Ruta                      | Entrada                                                                                        | Resultado                                                                                                                                |
| ------------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /works`             | `title`, `artist` y opcionalmente `album`, `year`, `recordingMbid`, `reference`                | `201` con la obra; `202` si alguna fuente no respondió (identidad provisional). `409 ALREADY_EXISTS` si la obra ya existe                |
| `PATCH /works/{id}`       | `field` (`title`, `album`, `year`, `genre`, `work-mbid`), `value`, `source`, `expectedVersion` | Obra corregida; la corrección manda sobre las fuentes                                                                                    |
| `POST /works/{id}/enrich` | `expectedVersion`                                                                              | `outcome`, `changes`, obra y fuentes fallidas. Si MusicBrainz no identifica artista o grabación, `502 PROVIDER_UNAVAILABLE` sin escribir |

El enriquecimiento consulta solo MusicBrainz, ListenBrainz (sin token) y Wikidata, con un presupuesto de tiempo por pedido, hasta 300 grabaciones por búsqueda y fuera de la transacción; si la obra cambió mientras tanto, `409 VERSION_CONFLICT`. No aprueba canciones ni cambia asignaciones, fijaciones, vetos, ediciones visibles o correcciones manuales; las fechas futuras de la obra se reproyectan en la misma orden. Las fusiones siguen en la CLI local. Desde la CLI firmada: `editorial.ts work-add`, `work-correct` y `work-enrich`.

## Límites actuales

El enlace con Spotify no regula el ritmo ni el presupuesto de pedidos, solo deja de llamar tras un límite de cuota dentro de un mismo proceso, y no comparte ese bloqueo entre procesos. No está listo para uso productivo, y no conviene correr importaciones completas repetidas con credenciales compartidas.
