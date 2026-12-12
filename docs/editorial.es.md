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

## Límites operativos

- Desde la primera asignación de fecha exitosa, `load-track`, `edit-description`, el reindexado, la reparación y el borrado de canciones quedan deshabilitados en esa tabla, y la reposición falla antes de llamar a ningún proveedor.
- El camino principal carga las ediciones directamente en este modelo. Las fechas cargadas por fuera (la carga alternativa con `load-track`) bloquean asignaciones de su año, y todavía no hay una orden de adopción: esa contingencia no puede pasar a este modelo hasta implementar `editorial adopt`.
- Un veto que alcanza más de 8 fechas programadas se guarda primero y las retira una por una; si se interrumpe, ejecutar `revalidate`.
- Una obra con referencias editoriales no puede retirarse por fusión.
- Desplegar la aplicación nueva antes de la primera asignación en una tabla desplegada: el código anterior escribe sin mirar el bloqueo.
- Desplegar la fundación (IAM) antes que la aplicación: el alta de canciones necesita `dynamodb:ConditionCheckItem`.
