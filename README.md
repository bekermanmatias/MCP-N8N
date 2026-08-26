# Pupuia n8n MCP — versión definitiva

MCP local para trabajar con workflows de n8n desde Codex en VS Code.

Arquitectura:

```text
VS Code + Codex
      |
      | MCP STDIO
      v
C:\tools\n8n-mcp
      |
      | HTTPS / X-N8N-API-KEY
      v
https://n8n.pupuia.com/api/v1
      |
      v
n8n VPS
```

## Qué resuelve

- Lista y lee workflows.
- Descarga workflows a `workflows/*.json`.
- Codex edita esos JSON directamente en VS Code.
- Valida nodos, conexiones y estructura antes de guardar.
- Usa control de versión para no pisar cambios hechos en la UI de n8n.
- Hace snapshot antes de cada cambio remoto.
- Guarda cambios con `publishIfActive=false`.
- Vuelve a leer el workflow después del PUT y verifica el contenido.
- Permite clonar y crear workflows inactivos.
- Lee ejecuciones para debugging.
- Incluye publish/unpublish y restore, pero se recomienda dejarlos deshabilitados en Codex al principio.

## Requisitos

- Windows + VS Code + Codex.
- Node.js 20 o superior.
- n8n Public API habilitada.
- API key de n8n.

## Instalación

Si ya tenés `C:\tools\n8n-mcp`, reemplazá su contenido por este proyecto conservando únicamente tu `.env` real si ya lo tenías.

Después:

```powershell
cd C:\tools\n8n-mcp
npm install
npm run check
npm run inspect
```

## .env

Copiá `.env.example` como `.env`:

```env
N8N_BASE_URL=https://n8n.pupuia.com/api/v1
N8N_API_KEY=TU_API_KEY
N8N_REQUEST_TIMEOUT_MS=30000
```

No subas `.env` a Git.

## Prueba con MCP Inspector

```powershell
cd C:\tools\n8n-mcp
npm run inspect
```

Probá en este orden:

1. `n8n_status`
2. `n8n_list_workflows`
3. `n8n_get_workflow`
4. `n8n_pull_workflow`
5. Editar el archivo generado en `workflows/`
6. `n8n_validate_workflow_file`
7. `n8n_push_workflow_file` con `confirm=SAVE_DRAFT`

## Configuración de Codex

Copiá el contenido de `codex-config.toml.example` a:

```text
C:\Users\TU_USUARIO\.codex\config.toml
```

Después reiniciá la extensión de Codex.

Podés verificar:

```powershell
codex mcp list
```

o usar `/mcp` dentro de Codex.

## Flujo normal desde VS Code

Ejemplo de instrucción a Codex:

```text
Buscá el workflow GrupoSet.
Hacé pull antes de editar.
Investigá las últimas ejecuciones fallidas.
Corregí el problema solicitado directamente en el archivo local.
Validalo.
Mostrame un resumen de los cambios.
Guardalo como draft en n8n.
No publiques.
```

El flujo esperado es:

```text
list/get
   |
pull
   |
workflows/*.json
   |
Codex edita
   |
validate
   |
snapshot remoto
   |
PUT ?publishIfActive=false
   |
GET posterior
   |
verificación
```

## Archivos locales

El formato de un workflow descargado es:

```json
{
  "_mcp": {
    "sourceId": "...",
    "sourceVersionId": "...",
    "sourceUpdatedAt": "...",
    "sourceActive": true,
    "pulledAt": "..."
  },
  "workflow": {
    "name": "...",
    "nodes": [],
    "connections": {},
    "settings": {}
  }
}
```

Codex debe editar solamente `workflow`.

`_mcp.sourceVersionId` sirve para detectar si otra persona modificó el workflow desde n8n después del pull.

## Seguridad

`n8n_push_workflow_file` no publica intencionalmente. Usa `publishIfActive=false`.

Los cambios de settings sobre un workflow publicado quedan bloqueados por defecto; si realmente querés cambiarlos, la herramienta exige `allowSettingsChanges=true`.

Los tools de publicación están incluidos en el servidor, pero no en el `enabled_tools` recomendado de Codex.

Cuando quieras habilitarlos, agregá:

```toml
"n8n_publish_workflow",
"n8n_unpublish_workflow",
"n8n_restore_snapshot"
```

y mantené:

```toml
default_tools_approval_mode = "writes"
```

## API key

Si tu edición de n8n permite scopes, usá como mínimo:

- `workflow:list`
- `workflow:read`
- `workflow:create`
- `workflow:update`
- `execution:list`
- `execution:read`

Agregá `workflow:activate` solamente si vas a habilitar publish/unpublish desde Codex.

No hace falta `workflow:delete`: este MCP deliberadamente no ofrece borrado.
