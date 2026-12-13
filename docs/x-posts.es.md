# Publicaciones en X

[English](x-posts.md)

Daywave comparte cada edición diaria en X. Cada publicación explica por qué Daywave eligió esa canción para ese día.

## Formato (decisión definitiva)

```
{título} · {artista} ({año})

{nota de X en inglés}

#{Artista} #{Álbum} #{Canción}
https://daywave.matiasgaleano.dev/tracks/AAAA-MM-DD
```

- **Encabezado:** título, artista y año de lanzamiento del catálogo.
- **Nota:** la nota de X de la edición (`xNote`), una pieza breve propia en inglés, escrita a mano y aprobada por Mati. No es un recorte de las notas del sitio, que siguen como están. Sin texto generado por IA ni descripciones genéricas de la canción. Ver [modelo editorial](editorial.es.md#notas-de-x).
- **Hashtags:** artista, álbum y canción, en ese orden, sin repetidos. Ver las reglas más abajo.
- **Enlace:** la URL permanente de la edición, siempre al final, para que X muestre su Player Card.
- Las publicaciones son en inglés, sin emojis ni hashtags genéricos.

La implementación está en `src/x-posts/post-text.ts` (`composeXPost`) y la cubre `test/x-posts/post-text.test.ts`.

## Reglas de los hashtags

Los hashtags son deterministas y usan solo los metadatos del catálogo:

1. Se quitan los sufijos de versión al final (`- Remastered`, `(Mono)`, `[2015 Mix]`), salvo que no quede nada.
2. Se eliminan los apóstrofos (`Don't` → `Dont`) y cualquier otro carácter no alfanumérico separa palabras.
3. Cada palabra lleva la primera letra en mayúscula y conserva el resto como está escrito (PascalCase: `Definitely Maybe` → `#DefinitelyMaybe`, `OutKast` → `#OutKast`). Las letras con acento se conservan.
4. Un valor sin letras, como el álbum `1989` o `21`, no genera hashtag.
5. Un hashtag repetido (sin distinguir mayúsculas) se omite y queda el primero. Si no queda ninguno, se omite la línea de hashtags y el enlace queda después de la línea en blanco.

## Largo

- X admite 280 caracteres ponderados. Cada URL cuenta 23. Las letras latinas, incluidas las acentuadas, y `·` cuentan 1. La mayoría de los demás alfabetos cuentan 2.
- Nunca se recorta. Si la publicación completa no entra, `composeXPost` devuelve `TOO_LONG` con el texto completo y su peso, para reescribir la nota; nunca se publica.
- La CLI editorial (`x-text`, `x-next`) muestra cada post con su peso y su estado antes de programarlo.

- El enlace permanente es la única URL admitida. Si se detecta un enlace adicional en la nota o en los metadatos, el post se bloquea completo.

## Operación

- En X Developer Console, confirmá que la app de @daywave365 tenga OAuth 1.0a con permiso **Read and write**. En **Keys and tokens**, obtené **Consumer Key** y **Consumer Secret**. Generá el **Access Token** y su **Secret** después de guardar el permiso.
- Desde la raíz del repositorio, ejecutá `bash scripts/setup-github-secrets.sh --x`. Los cuatro valores se piden sin eco y se guardan en el entorno `secrets` de GitHub.
- Una vez que el workflow y el rol estén desplegados, ejecutá `sync-secrets` desde `main`. Verifica la cuenta con `GET /2/users/me` antes de guardar los cuatro parámetros en Parameter Store. El operador puede repetir la comprobación con `node scripts/x-posts.ts verify-identity` y un perfil autorizado. El primer paso también requiere que `SPOTIFY_CLIENT_ID`, `SPOTIFY_CLIENT_SECRET` y `SPOTIFY_REFRESH_TOKEN` estén configurados en el entorno `secrets`.
- `node scripts/x-posts.ts status --date=AAAA-MM-DD` consulta el estado. `publish --date=AAAA-MM-DD` previsualiza y requiere `--write` para publicar. `reconcile --date=AAAA-MM-DD` consulta los posts propios por el enlace de la edición y actualiza el estado. `delete --date=AAAA-MM-DD --write` borra el post registrado para esa fecha.
- Agregá la nota en inglés mediante carga o importación, o con `node scripts/maintenance.ts edit-description --date=AAAA-MM-DD --description-file=nota.txt --english`. La edición requiere `--write` para persistir. `node scripts/catalog.ts status` informa los problemas de publicación para la ventana del catálogo.
- La publicación automática está apagada. El bot todavía compone con `descriptionEn`; antes de encenderlo tiene que pasar a usar la `xNote` aprobada. Como comparte el compositor, las ediciones que antes bloqueaba por hashtags repetidos o sin letras (discos homónimos, un single con el nombre de la canción) ahora saldrían con menos hashtags. Una `xNote` aprobada no se vence si después cambian el formato o las reglas de hashtags.
- Si el resultado del envío es incierto, reconciliá por el enlace de la edición. El bot espera 15 minutos antes de considerar un nuevo intento y exige una lectura completa de la ventana. Después de corregir una edición bloqueada por validación local, repetí `publish` para revalidarla.
