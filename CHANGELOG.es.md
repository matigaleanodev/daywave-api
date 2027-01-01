# Registro de cambios

[English](CHANGELOG.md)

## 1.8.0

- Agrega endpoints públicos de Cover Art Archive para las canciones del día y los extras. La tapa se ofrece cuando el grupo de lanzamiento de MusicBrainz coincide con el álbum de la edición.
- Usa la tapa verificada en el arte para redes, con la funda de Daywave como respaldo.

## 1.7.2

- Retira las cuatro alarmas de CloudWatch de los procesos programados. Funciones, logs, schedulers y el tópico de avisos no cambian.

## 1.7.1

- Daywave pasa a `daywave.club`: la API lo acepta por CORS junto al dominio anterior, que redirige al nuevo, y los enlaces en redes y en X y el dominio de la imagen social lo usan. La reconciliación de Meta y X también reconoce publicaciones hechas con el enlace anterior.

## 1.7.0

- Habilita los schedulers de la sincronización de la playlist y de la distribución en Meta (Instagram, Threads y Facebook). X sigue manual. Nada se publica antes de la fecha de cada edición: las redes esperan a que la fecha empiece en todas las zonas y la playlist solo agrega días terminados.

## 1.6.1

- El modelo por defecto del curador autónomo es `gpt-6-luna`; `openai/model` en Parameter Store sigue reemplazándolo. Documenta el ingreso seguro de la clave de OpenAI.

## 1.6.0

- Agrega el curador autónomo como último paso del tick editorial: mantiene una programación móvil de 30 días y siete canciones de reserva sin aprobación manual, y descubre canciones con el modelo y MusicBrainz, ListenBrainz y Wikidata (nunca Spotify). Respeta las decisiones manuales, las fechas fijadas y los vetos, y es idempotente: como máximo una fecha por tick.
- El actor `system` puede aprobar lo que cumple las reglas, registrar identificaciones verificadas y dar de alta obras nuevas; aceptar revisiones sigue siendo de Mati.
- Actualiza los permisos del rol editorial (parámetros de OpenAI, guía, precedentes y obras del catálogo) y el boundary `runtime`.

## 1.5.0

- Resuelve la reproducción de Spotify bajo demanda para ediciones diarias y extraordinarias visibles. Las identificaciones editoriales se conservan separadas de los datos temporales de reproducción.
- Retira el generador legado e incorpora un procedimiento protegido de limpieza con ensayo, backup, escritura autorizada y verificación separados.
- Actualiza los permisos de reproducción de la API e incorpora un rol temporal de limpieza.

## 1.4.3

- La sonda de aislamiento de escritura de la tabla ejecuta ahora sus llamadas una por vez y reintenta solo los conflictos transitorios de transacción (hasta 3 veces, conservando la evidencia de cada intento), de modo que los choques entre operaciones sobre la misma clave reservada ya no dejan resultados sin clasificar. Actualiza seis Lambdas; sin cambios en IAM, la tabla, los schedulers ni el contrato de la API.

## 1.4.2

- Corrige los workflows de las sondas para guardar siempre la matriz y el diagnóstico, incluso si la sonda falla, conservando su código de salida y distinguiendo el fallo de la sonda del fallo de guardado. Sin cambios en el código de la aplicación.

## 1.4.1

- Agrega una sonda de aislamiento de escritura de la tabla que comprueba los permisos reales de cada identidad sin escribir: `editorial.ts probe`, la acción `probe` de `editorial-load`, la etapa `probe-social` de la fundación y un evento de sonda en las Lambdas con rol de escritura.

## 1.4.0

- Aísla la tabla: solo los roles del proyecto pueden escribir ítems (resource policy) y se activa la protección contra eliminación.
- Agrega el rol `tracks365-editorial-loader` y el workflow manual `editorial-load`: insumos privados en S3, backup obligatorio y un hash del manifiesto que ata la carga al dry-run revisado.
- El CLI editorial acepta las credenciales OIDC de GitHub Actions sin perfil.
- Agrega la etapa `foundation / update-iam` para publicar desde GitHub Actions los cambios de boundaries ya existentes.

## 1.3.0

- Agrega distribución en Instagram, Facebook y Threads, con arte propio y registros independientes por canal.
- Agrega una CLI para comprobar cuentas, previsualizar y ensayar publicaciones de manera aislada.
- Separa la sincronización de credenciales y permite preparar la fundación sin desplegar la API.
- Corrige la descripción de la fundación para que el plan compare la plantilla sin diferencias de codificación.
- La sincronización de Meta y Threads corre como un job directo de `sync-secrets` y sus errores indican si un secreto falta, está vacío o tiene un formato inválido.
- El arte social de Instagram, Threads y Facebook usa la identidad definitiva de la web (lino, marino y ámbar) y el anuncio de prelanzamiento muestra el lema solo en el pie.
- Los registros de distribución conservan el motivo sanitizado de un rechazo de Meta o Threads (código, subcódigo y mensaje), y el CLI y los workflows de fundación lo muestran, incluida la nueva etapa `status-social`.
- `check-social` verifica que el token de Facebook sea de la Página configurada, además de su validez, vencimiento, permisos y tareas, e informa qué solo prueba una publicación real.

## 1.2.0

- El detalle de una edición publicada puede incluir la nota editorial en inglés opcional, `descriptionEn`.
- El job de publicación en X usa la nota en inglés y registra el estado del envío para evitar publicaciones duplicadas. El Scheduler está deshabilitado por defecto.
- La fundación IAM usa permissions boundaries separados para los roles de ejecución y entrega.
