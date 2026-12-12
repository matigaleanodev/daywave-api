# Modelo editorial

[English](editorial.md)

Propuestas, aprobaciones, asignación de fechas, vetos e historial sobre el [catálogo canónico](catalog.es.md) (`src/editorial`). La API pública solo lee la proyección `TRACK`, que contiene ediciones aprobadas con enlace de Spotify; las fechas futuras siguen ocultas hasta que empiezan.

## Reglas

Reglas deterministas (política 1.2): una obra aparece una vez por año editorial; 20 días entre canciones del mismo artista principal, con excepciones explícitas y registradas; géneros excluidos; vetos; sin datos faltantes; las dos notas (español e inglés) aprobadas. Las preferencias (álbum, artistas relacionados, frecuencia anual) solo avisan. Una fecha ya visible en algún lugar no cambia de canción.

## CLI

```bash
node scripts/editorial.ts help
node scripts/editorial.ts propose --work=<id> --local
```

Sin `--write` no se guarda nada. `--local` trabaja sobre los archivos de `.tmp/catalog` y no llama a ningún proveedor; `link` solo registra una referencia de Spotify. `revalidate` reproyecta lo programado con el catálogo actual; `catalog.ts` lo hace después de escribir.

## Carga de una programación aprobada

`load` lleva una programación aprobada (`editions` y `reserve`) a este modelo con los mismos casos de uso: copia al destino las obras que falten desde el catálogo de `--dir`, propone, aprueba, registra los enlaces verificados, asigna y fija. Las reservas quedan con la selección aprobada, sin fecha y sin notas.

```bash
node scripts/editorial.ts load --file=programacion.json --local            # ensayo
node scripts/editorial.ts load --file=programacion.json --accept-file=revisiones.json --local --write
node scripts/editorial.ts rollback --file=programacion.json --reason=M --local --write
```

- Usa `catalog.json`, `import-run.json` y `spotify-links.json` de `--dir`: no resuelve fuentes ni llama a Spotify. Un enlace que no está `verified` no se registra y la fecha queda fuera de la proyección.
- Sin `--write`, todo se ensaya contra el destino real con escrituras en memoria. Termina con código 2 si alguna fecha no queda publicable o alguna reserva no queda preparada.
- Las revisiones (por ejemplo, confianza baja) solo se resuelven con `--accept-file`, que asigna una lista de códigos a cada fecha o `reserva-N`. Una revisión que aparece al asignar se agrega al archivo y se repite la carga.
- No pisa un enlace de Spotify distinto que ya exista ni carga una fecha que ya sea visible en algún huso: esas fechas quedan bloqueadas y se resuelven con las órdenes editoriales.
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
- Todavía no se distinguen fechas protegidas y provisorias: llega con el cierre semanal.
- `load --x-notes=notas.json` carga `{ "notes": { "AAAA-MM-DD": { "text": "...", "approved": false } } }` como un paso aparte que nunca bloquea la fecha. No pisa una nota distinta ya guardada y solo aprueba lo que el archivo marca como `approved`, en una nota nunca aprobada: una aprobación vencida se informa para que Mati la revise y apruebe a mano, nunca se renueva desde el archivo.

## Límites operativos

- Desde la primera asignación de fecha exitosa, `load-track`, `edit-description`, el reindexado, la reparación y el borrado de canciones quedan deshabilitados en esa tabla, y la reposición falla antes de llamar a ningún proveedor.
- El camino principal carga las ediciones directamente en este modelo. Las fechas cargadas por fuera (la carga alternativa con `load-track`) bloquean asignaciones de su año, y todavía no hay una orden de adopción: esa contingencia no puede pasar a este modelo hasta implementar `editorial adopt`.
- Un veto que alcanza más de 8 fechas programadas se guarda primero y las retira una por una; si se interrumpe, ejecutar `revalidate`.
- Una obra con referencias editoriales no puede retirarse por fusión.
- Desplegar la aplicación nueva antes de la primera asignación en una tabla desplegada: el código anterior escribe sin mirar el bloqueo.
- Desplegar la fundación (IAM) antes que la aplicación: el alta de canciones necesita `dynamodb:ConditionCheckItem`.
