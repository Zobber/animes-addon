<div align="center">

<img src="public/logo.svg" alt="Logo de Animes" width="112" height="112" />

# Animes

**Addon de Stremio y Nuvio para anime subtitulado y doblado al español**

Catálogos, metadatos y enlaces reproducibles agregados desde múltiples fuentes de anime en español.

![Node.js](https://img.shields.io/badge/Node.js-%E2%89%A522-339933?logo=node.js&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-5.x-3178C6?logo=typescript&logoColor=white)
![Deploy](https://img.shields.io/badge/Deploy-Vercel-000000?logo=vercel&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-blue)

[Instalar](https://animes-addon.vercel.app/manifest.json) · [Configurar](https://animes-addon.vercel.app/configure) · [Contribuir](CONTRIBUTING.md) · [English](README.md) | **Español**

</div>

---

## Descripción

Animes reúne catálogos, metadatos y streams de múltiples fuentes de anime en español detrás de un único addon para Stremio y Nuvio.

## Instalación rápida (instancia pública)

- **Configurar e instalar:** [`https://animes-addon.vercel.app/configure`](https://animes-addon.vercel.app/configure)
- **URL directa del manifest:** `https://animes-addon.vercel.app/manifest.json`

> Abre `/configure` para personalizar fuentes, prioridad de hosters y preferencia de doblaje, e instálalo directamente en Stremio o Nuvio. Para uso intensivo o límites propios, revisa la sección de [Autoalojamiento](#autoalojamiento).

### Características principales

- **Agregación multifuente:** Busca automáticamente en todas las fuentes activas usando IDs nativos o externos (`IMDB`, `TMDB`, `Kitsu`, `MAL`, `AniList`, `aniDB`).
- **Respuestas rápidas:** Consulta las fuentes en paralelo con un límite estricto de tiempo para que un sitio lento nunca bloquee la reproducción.
- **Configuración en la URL:** Personaliza fuentes, orden de hosters, idioma de audio y catálogos desde `/configure` — sin cuentas, cookies ni base de datos.

## Fuentes

| Fuente | Catálogos | Streams | Por defecto | Notas |
|---|---|---|---|---|
| **AnimeAV1** | Búsqueda, Géneros, En Emisión | Directos + externos opcionales | Activa | — |
| **Henaojara** | Búsqueda, Géneros, En Emisión | Directos + externos opcionales | Activa | — |
| **TioAnime** | Búsqueda, Géneros, En Emisión | Directos + externos opcionales | Activa | — |
| **Latanime** | Búsqueda, Géneros, En Emisión | Directos + externos opcionales | Activa | La búsqueda por texto puede no estar disponible en servidores datacenter |
| **MonosChinos** | Búsqueda, En Emisión | Directos + externos opcionales | Activa | — |
| **Apotoxin** | — | Torrents / embeds | Activa | Solo *Detective Conan*; desactívala con `disabled=apotoxin` |
| **JKAnime** | Búsqueda, En Emisión | Directos + externos opcionales | Opcional | Actívala con `sources=jkanime` |

La reproducción directa dentro de la app soporta **MP4Upload**, **YourUpload** y **Uqload**. Otros hosters pueden mostrarse como enlaces para navegador con `externalStreams=true`.

## Configuración

Usa [`/configure`](https://animes-addon.vercel.app/configure) para generar tu URL personalizada:

```text
https://<host>/<ajustes>/manifest.json
```

| Opción | Valores | Descripción |
|---|---|---|
| `disabled` | IDs de fuentes separados por coma | Desactiva las fuentes indicadas |
| `order` | IDs de fuentes (máx. 6) | Define el orden de prioridad para catálogos y streams |
| `hosters` | Nombres de hosters (máx. 6) | Mueve los hosters indicados al inicio |
| `audio` | `latino`, `castellano` | Prioriza los doblajes elegidos sin ocultar otros enlaces |
| `maxResults` | `1`–`30` | Limita la cantidad de streams devueltos |
| `sources` | `jkanime` | Activa fuentes opcionales |
| `providers` | IDs de fuentes | Reactiva fuentes pausadas temporalmente por salud |
| `externalStreams` | `true` | Añade enlaces externos para abrir en el navegador |
| `onAirCatalogs` | IDs de fuentes | Agrega catálogos «En Emisión» al manifest |

## Autoalojamiento

Requiere **Node.js 22+**.

```bash
git clone https://github.com/Zobber/animes-addon.git
cd animes-addon
npm ci
npm run build
PORT=5414 node dist/index.js
```

Abre:
- Manifest: `http://127.0.0.1:5414/manifest.json`
- Panel de configuración: `http://127.0.0.1:5414/configure`

Opcionalmente puedes definir `TMDB_API_READ_TOKEN` (JWT v4) o `TMDB_API_KEY` (llave v3) en `.env` para consultas de metadatos en TMDB; de lo contrario, los IDs externos usan Cinemeta automáticamente.

## Contribuir

¡Las contribuciones son bienvenidas! Lee [CONTRIBUTING.md](CONTRIBUTING.md) antes de abrir un pull request.

## Créditos y licencia

Inspirado en **pigamer37**. No está afiliado, respaldado ni aprobado por ninguno de los sitios consultados ni por TMDB; todas las marcas y contenidos pertenecen a sus respectivos propietarios.

Publicado bajo la [Licencia MIT](LICENSE).
