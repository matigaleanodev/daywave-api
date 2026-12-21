# Modelo editorial

[English](editorial.md)

Propuestas, aprobaciones, asignación de fechas, vetos e historial sobre el [catálogo canónico](catalog.es.md) (`src/editorial`). La API pública solo lee la proyección `TRACK`, que contiene ediciones aprobadas cuya grabación tiene identificación propia para reproducirse; las fechas futuras siguen ocultas hasta que empiezan.

## Cero persistencia de Spotify

Nada que venga de Spotify (IDs de pista, artista o álbum, URI, URL, portadas, popularidad, respuestas de disponibilidad) se guarda en DynamoDB, archivos, logs ni eventos. La proyección `TRACK`, las extraordinarias y sus eventos conservan `workId` y `recordingId`; la reproducción se resuelve bajo demanda con datos propios. Los escritores heredados (cargas manuales, reemplazo, catálogos locales) rechazan entradas con `spotifyTrackId`, `spotifyUrl`, `coverUrl` o `spotifyArtistId`, y la unicidad usa claves propias (título y artista normalizados).

## Reglas

Reglas deterministas (política 1.2): una obra aparece una vez por año editorial; 20 días entre canciones del mismo artista principal, con excepciones explícitas y registradas; géneros excluidos; vetos; sin datos faltantes; las dos notas (español e inglés) aprobadas. Las preferencias (álbum, artistas relacionados, frecuencia anual) solo avisan. Una fecha ya visible en algún lugar no cambia de canción.

## CLI

```bash
node scripts/editorial.ts help
node scripts/editorial.ts propose --work=<id> --local
```

Sin `--write` no se guarda nada. `--local` trabaja sobre los archivos de `.tmp/catalog` y no llama a ningún proveedor; `link` solo registra la identificación propia de la grabación: `--identification=verified`, o `accepted` con `--tolerate=motivo,motivo` (`duration-unknown`, `duration-mismatch`, `other-version`, `title-mismatch`). Nunca acepta IDs, URI ni URL de Spotify; cambiar la identificación reinicia la disponibilidad guardada. `revalidate` reproyecta lo programado con el catálogo actual; `catalog.ts` lo hace después de escribir.

## Carga de una programación aprobada

`load` lleva una programación aprobada (`editions` y `reserve`) a este modelo con los mismos casos de uso: copia al destino las obras que falten desde el catálogo de `--dir`, propone, aprueba, registra la identificación `verified` de las grabaciones verificadas, asigna y fija. Las reservas quedan con la selección aprobada, sin fecha y sin notas.

```bash
node scripts/editorial.ts load --file=programacion.json --local            # ensayo
node scripts/editorial.ts load --file=programacion.json --accept-file=revisiones.json --local --write
node scripts/editorial.ts rollback --file=programacion.json --reason=M --local --write
```

- Usa `catalog.json`, `import-run.json` y `spotify-links.json` de `--dir`: no resuelve fuentes ni llama a Spotify. Una grabación cuyo resultado no es `verified` queda sin identificación y su fecha fuera de la proyección. Los IDs o URL de archivos de enlaces anteriores se ignoran.
- Sin `--write`, todo se ensaya contra el destino real con escrituras en memoria. Termina con código 2 si alguna fecha no queda publicable o alguna reserva no queda preparada.
- Las revisiones (por ejemplo, confianza baja) solo se resuelven con `--accept-file`, que asigna una lista de códigos a cada fecha o `reserva-N`. Una revisión que aparece al asignar se agrega al archivo y se repite la carga.
- No pisa una identificación ya registrada ni carga una fecha que ya sea visible en algún huso: esas fechas quedan bloqueadas y se resuelven con las órdenes editoriales.
- Un error inesperado (red, límites de DynamoDB) bloquea ese paso y la carga sigue con el resto; el informe lo muestra como `INTERNAL`.
- Cada paso tiene un identificador derivado de `--run` (por defecto, el nombre del archivo): repetir la carga no cambia nada y una interrupción se recupera repitiéndola. Cambiar las notas con el mismo `--run` da `REQUEST_REUSED`; para eso está `revise`.
- `rollback` solo deshace propuestas creadas por esa carga, en fechas que todavía ocupan, sin revisiones posteriores y aún no visibles; lo demás se informa y se conserva. No desactiva el modelo editorial ni borra enlaces, obras copiadas o historial. Termina con código 2 si algo quedó sin revertir. Después de revertir, una carga nueva necesita otro `--run`.

## Notas de X

Cada entrada puede tener su propia nota en inglés para X (`xNote`), aparte de las notas del sitio. Escribirla nunca cambia la revisión de la entrada, las notas del sitio, sus aprobaciones ni la proyección pública, y no hace falta para que una edición se publique.

```bash
node scripts/editorial.ts x-note 2027-01-01 --text="..." --local --write   # propuesta, sin aprobar
node scripts/editorial.ts x-note 2027-01-01 --approve --local --write      # solo aprueba Mati
node scripts/editorial.ts x-text 2027-01-01 --local                         # post completo, peso y estado
node scripts/editorial.ts x-next --local [--from=F] [--count=10] [--json]
```

- `x-note` recibe una entrada o la fecha que ocupa. Un texto nuevo sube la versión de la nota de X y pierde su aprobación; `--expected-x-revision` evita pisar la edición de otro. Aprobar exige una nota válida cuyo post entre en 280.
- Una nota válida tiene de 40 a 500 caracteres, un solo párrafo, sin comillas, hashtags, enlaces, emojis ni puntos suspensivos al final, y no es la nota del sitio en inglés ni un recorte de ella.
- La aprobación cubre el texto, los datos del catálogo del post, las notas del sitio y la fecha: si cambia algo, queda vencida y el post vuelve a pendiente.
- `x-next` lista un post por día desde mañana en `America/Argentina/Buenos_Aires`, también fechas futuras, sin cambiar lo que muestra la API pública. Cada post queda `approved`, `pending`, `invalid` (problemas de la nota o más de 280, que se muestra completo con su peso) o `incomplete` (sin edición, sin nota o con datos faltantes). Solo está listo para programar si está aprobado y su edición puede proyectarse; si no, dice qué falta (por ejemplo `sin-enlace-de-spotify`).
- Cada post indica si su fecha está `visible`, `protected` (semana cerrada) o `provisional`.
- `load --x-notes=notas.json` carga `{ "notes": { "AAAA-MM-DD": { "text": "...", "approved": false } } }` como un paso aparte que nunca bloquea la fecha. No pisa una nota distinta ya guardada y solo aprueba lo que el archivo marca como `approved`, en una nota nunca aprobada: una aprobación vencida se informa para que Mati la revise y apruebe a mano, nunca se renueva desde el archivo.

## Operación semanal

Un tick por hora (`src/editorial/tick.ts`, Lambda `tracks365-api-editorial`) corre cinco pasos en orden fijo: cierre, revalidación, disponibilidad, contingencia y banco. No escribe nada mientras falte `CONFIG/editorial-model` (carga inicial sin hacer) o no se haya corrido `tick enable`; un candado impide dos ticks a la vez, y un paso que falla abre un aviso crítico mientras los demás siguen. Los pasos que dependen de uno fallido o salteado también se saltean.

```bash
node scripts/editorial.ts tick status
node scripts/editorial.ts tick enable --reason=M --write     # además hace falta el Scheduler habilitado
node scripts/editorial.ts alerts [--status=open|resolved|all]
node scripts/editorial.ts bank [show] | bank set <e1,e2,...> --reason=M --write | bank refresh
node scripts/editorial.ts availability                         # solo lectura, no llama a Spotify
```

- **Cierre semanal.** Por defecto el sábado a las 20:00 de `America/Argentina/Buenos_Aires` (guardado en `CONFIG/editorial`); protege del lunes al domingo siguientes y se registra una sola vez. Se rechaza un horario que cerraría después de que el lunes empiece a verse en algún huso (domingo 10:00 UTC, con dos horas de margen). Cambiarlo nunca quita protección ya dada.
- **Revalidación.** Cada tick revisa las 30 fechas siguientes con las mismas reglas que una asignación y mantiene un aviso por problema: huecos, fijadas comprometidas y revisiones que se acercan. Nunca reprograma.
- **Contingencia.** Solo en fechas protegidas y todavía no visibles: la edición programada si sigue siendo válida, después el banco en su orden, después una entrada aprobada del catálogo (mayor separación del artista, aprobada hace más, id); si no hay, no publica y avisa. El banco se evalúa en orden, respaldo por respaldo, con las reglas y una resolución en el momento: `unavailable` o `ambiguous` pasan al siguiente; una falla técnica (timeout, límite de solicitudes, credenciales o caída) corta la fecha sin consumir respaldos y se reintenta en el próximo tick. Si el banco no da ningún respaldo usable (no disponibles, ambiguos, descartados por las reglas o banco vacío), abre el aviso crítico `bank-exhausted#fecha` y sigue con el catálogo aprobado. El motivo del reemplazo indica la posición del respaldo usado. Nunca aprueba nada, no toca fijadas ni visibles y no reemplaza una edición con revisión pendiente o piezas faltantes. Una disponibilidad `unknown` nunca reemplaza.
- **Banco de reservas.** Hasta siete entradas aprobadas, sin fecha y elegibles en `BANK/current`; su orden es la prioridad. El tick retira lo que dejó de ser elegible y repone desde las aprobadas hace más; `bank set` (solo Mati) fija el orden.
- **Curador autónomo.** El último paso del tick (`curate`, `src/curator/autopilot.ts`) mantiene una programación móvil de 30 días más un colchón de 7 sin que nadie apruebe canciones. Como máximo una fecha por tick y solo cuando toca: la primera vez, 7 días después de la última ejecución completa, o antes si hay un hueco en los próximos 14 días. Completa solo fechas sin edición (nunca fijadas, protegidas ni visibles) y repone el banco cuando está corto, con el modelo (`openai/api-key` y `openai/model` en Parameter Store) y MusicBrainz, ListenBrainz y Wikidata para descubrir; Spotify nunca es fuente. Una propuesta que cumple las reglas, con notas verificadas en ambos idiomas y sin revisión abierta, se crea, se aprueba, se identifica (`verified`, solo si la reproducción se resuelve bajo demanda) y se asigna con el actor `system`; lo que pide una decisión queda afuera y se reintenta a las 6 horas. El estado vive en `JOB/CURATOR#state`; cada orden lleva un `requestId` derivado, así que una ejecución interrumpida se retoma. `tick disable` lo detiene.
- **Disponibilidad en Spotify.** Las fechas asignadas se comprueban 72 y 24 horas antes de verse en UTC+14, resolviendo la canción en ese momento (mercado AR) y guardando solo el veredicto propio. `ambiguous` (resultado dudoso o identificación incorrecta) es un estado aparte: abre `link-ambiguous#fecha` para que decida Mati y nunca retira la edición ni consume respaldos. `unavailable` exige dos negativas separadas por al menos una hora; timeouts y errores del servidor no concluyen, y un 429 al pedir el token o consultar una pista corta la tanda, incluso con `Retry-After: 0`. La espera completa se mantiene en un bloqueo compartido que solo se puede extender. El presupuesto cuenta las solicitudes de token y de pista, verifica el tiempo para cada llamada y difiere los chequeos sin margen. Los reintentos se hacen en comprobaciones posteriores. Cada veredicto solo vale para la identificación vigente de la grabación. La indisponibilidad confirmada retira la proyección futura en la misma transacción y conserva la asignación y el historial publicado.
- **Avisos.** La contingencia guarda el reemplazo y los avisos de contingencia y cambio de X en la misma transacción. El tick reclama los pendientes por versión con vencimiento, registra intentos y distingue errores recuperables de definitivos. El tópico SNS estándar puede duplicar una entrega si aceptó el mensaje y se perdió la confirmación. Los avisos llevan fechas, ids y códigos.
- **Reintentos técnicos.** El Scheduler reintenta la entrega una vez con una antigüedad máxima de 15 minutos. La cola asíncrona de la Lambda editorial vence a los 15 minutos y no reintenta errores de función. Los pasos que fallan y pueden registrar y procesar su aviso quedan en el informe del tick. Un fallo sin ese respaldo llega a la alarma técnica de Lambda. El siguiente tick recupera los pendientes.

## API protegida

Una API HTTP aparte (`365-tracks-admin-api`) expone los casos de uso de la cola, el [catálogo](catalog.es.md#api-protegida) y sus enlaces, el calendario, el banco y la preparación de X en `/api/admin/...` con IAM (SigV4), sin CORS y con límites de tráfico. `GET /api/admin/x/next` lista los próximos diez posts con la protección de cada fecha.

Las escrituras llevan `requestId` y admiten `dryRun`. Las decisiones requieren `reason`. Para editar un día, enviar `expectedVersion` con la versión de calendario o decisión (0 si el día aún no existe). Mover una entrada entre días exige además `expectedSource: { date, version }` de la fecha de origen. Para registrar la identificación propia de una grabación (`PUT /works/{id}/spotify`), enviar el identificador de grabación, `identification` (`verified`, o `accepted` con al menos un motivo en `tolerate`), la versión de obra y `expectedLinkVersion` del detalle de obra (0 si falta); si la grabación pertenece a una fecha ya visible, exige además `override` y `reason`, porque las tolerancias pueden cambiar qué pista se resuelve. Un ID, URI o URL de Spotify en el cuerpo devuelve `400` (política de cero persistencia). Las modificaciones de entradas y notas de X usan `expectedRevision` y `expectedXRevision`, respectivamente. Para fijar el banco, usar su `expectedVersion` de `GET /bank`. Una versión distinta devuelve `409 VERSION_CONFLICT`. Cambiar una fecha cerrada requiere `override` explícito y motivo. Repetir la misma orden autenticada devuelve el resultado guardado y su identificador de evento.

Las respuestas usan `{ data, evaluation, eventId }`. `eventId` es nulo en lecturas, ensayos u órdenes que no generan un evento. Los errores del handler usan `{ error: { code, message, requestId } }` y, cuando corresponde, añaden `evaluation`. Mientras no exista la carga inicial, se admiten lecturas y ensayos (las escrituras efectivas devuelven `409 EDITORIAL_MODEL_INACTIVE`).

Extraordinarias: `POST /api/admin/extras` con `requestId`, `reason` (motivo de la solicitud, obligatorio), `date`, `publishAt` (instante UTC), `workId`, `recordingId` opcional, las dos notas (`notes: { es, en }`) y, opcionales, `ephemerisId`, `guideVersion`, `promptVersion`, `exception` y `accept`. Aplica las mismas reglas que una asignación, registra la identidad IAM de quien opera y nunca cambia la programación diaria. Una extraordinaria guardada ya está aprobada y no se edita ni se borra. `GET /api/admin/extras?year=` (o `from` y `to`) y `GET /api/admin/extras/{date}/{id}` las muestran, también las futuras, con `published`. CLI: `extra-add <fecha> --work=<id> --publish-at=<instante> --notes-es=... --notes-en=... --reason=...`, `extras --year=<año>` y `extra <fecha> <id>` (solo contra la API).

Efemérides y reservas de fecha: `GET /api/admin/events` (filtros `from` y `to` juntos, hasta 92 días, `kind`, `priority`, `status`, `artistId`, `workId`), `GET /api/admin/events/{id}` (registro, fuentes, evidencia e historial) y `GET /api/admin/events/collection` (estado de la recopilación mensual). `POST /api/admin/events` registra a mano una efeméride con el mismo modelo que la recopilación: `kind`, `label`, el sujeto (`slug` para fechas manuales; `artistId`, `workId`, `releaseGroupMbid` o `wikidata` para las demás), la fecha con su precisión (`month`, `day`, `year`, `precision`), `recurrence`, `priority: { level, year }` opcional y entre 1 y 10 `sources: [{ provider, reference, publisher?, aspect? }]`. Una red social no alcanza para verificar. `PATCH /api/admin/events/{id}` corrige etiqueta, fecha, entidades o duelo y agrega fuentes, y en un pedido aparte cambia la prioridad de un año editorial; nunca cambia el tipo, el sujeto ni el estado. La reverificación acotada consulta a los proveedores con un plazo de 10 segundos y, si no responden, registra el chequeo como no disponible sin cambiar el estado. `POST /api/admin/events/{id}/verify`, `reject`, `reopen` y `reverify` (reverificación acotada de una efeméride) llevan `expectedVersion` y motivo. `GET /api/admin/reservations?from=&to=` lista las fechas reservadas, y `PUT` y `DELETE /api/admin/days/{date}/reservation` reservan o liberan una fecha con la versión del día. Registrar una efeméride nunca crea una extraordinaria. En una asignación, las excepciones E-1 y E-2 requieren `exception.ephemerisId`. CLI: `AWS_PROFILE=<perfil> ADMIN_API_URL=<AdminApiUrl> node scripts/events.ts help` (`list`, `show`, `collection`, `add`, `edit`, `verify`, `reject`, `reopen`, `reverify`, `reservations`, `reserve`, `release`). La recopilación no se ejecuta desde la CLI: corre como un paso del tick editorial.

Para las operaciones de la API, ejecutar `AWS_PROFILE=<perfil> ADMIN_API_URL=<AdminApiUrl> node scripts/editorial.ts`. La CLI `scripts/x-posts.ts` ofrece `text --date=F`, `next --count=10` y `note <entrada>` con el mismo perfil y URL. Las escrituras se ensayan por defecto y solo se confirman con `--write`. Usar `--local` para las pruebas en memoria o un endpoint local de DynamoDB para los ensayos de integración. La carga inicial, su reversión y los controles operativos conservan el acceso de herramientas con un perfil separado.

## Sincronización y reconciliación de playlists

La sincronización resuelve en el momento solo las ediciones pendientes y guarda por edición `{fecha, extraordinaria, instante, origen}`, sin IDs. Si la pista ya está en la playlist real, se adopta; dos ediciones con la misma pista entran una sola vez. Tras una escritura ambigua, la corrida siguiente relee la playlist, resuelve y adopta o recién entonces agrega: nunca reenvía a ciegas. Como no se guarda el ID anterior, nunca se quita nada automáticamente: una edición registrada que ya no aparece se informa como deriva para revisión manual y no se re-agrega sola.

## Límites operativos

- Desde la primera asignación de fecha exitosa, `load-track`, `edit-description`, el reindexado, la reparación y el borrado de canciones quedan deshabilitados en esa tabla.
- El camino principal carga las ediciones directamente en este modelo. Las fechas cargadas por fuera (la carga alternativa con `load-track`) bloquean asignaciones de su año, y todavía no hay una orden de adopción: esa contingencia no puede pasar a este modelo hasta implementar `editorial adopt`.
- Un veto que alcanza más de 8 fechas programadas se guarda primero y las retira una por una; si se interrumpe, ejecutar `revalidate`.
- Una obra con referencias editoriales no puede retirarse por fusión.
- Desplegar la aplicación nueva y deshabilitar las escrituras en la tabla para las identidades usadas por ejecutables históricos antes de la primera escritura editorial. El código viejo puede escribir sin consultar el marcador. Usar una identidad separada para el cargador editorial actualizado.
- Desplegar la fundación (IAM) antes que la aplicación: el alta de canciones necesita `dynamodb:ConditionCheckItem`.
