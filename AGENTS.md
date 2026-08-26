# AGENTS.md — Reglas para Codex al trabajar con n8n

## Flujo obligatorio

1. Antes de editar un workflow existente, usar `n8n_pull_workflow`.
2. Editar solamente el objeto `workflow` del archivo `workflows/*.json`.
3. No modificar manualmente el objeto `_mcp`.
4. Antes de guardar, usar `n8n_validate_workflow_file`.
5. Guardar cambios con `n8n_push_workflow_file` y `confirm=SAVE_DRAFT`.
6. El push debe permanecer como draft; no publicar automáticamente.
7. Si aparece un conflicto de `versionId`, volver a hacer pull y reconciliar los cambios.
8. Antes de investigar fallos, usar `n8n_list_executions` y luego `n8n_get_execution`.
9. No publicar, despublicar ni restaurar snapshots sin una solicitud explícita del usuario.
10. No eliminar workflows desde este MCP.

## Edición de workflows

- Conservar nodos y conexiones no relacionados con el cambio solicitado.
- Conservar referencias de credentials existentes salvo que el usuario pida cambiarlas.
- No inventar IDs de credenciales.
- Al crear nodos nuevos, usar nombres únicos, IDs únicos y posiciones válidas.
- Revisar expresiones de n8n, referencias `$json`, `$node`, `$items`, `$env` y nombres de nodos.
- Para nodos Code, mantener el código en `parameters` tal como requiere n8n.
- No introducir secretos en el JSON local.
- No modificar `_mcp.sourceId`, `_mcp.sourceVersionId` ni timestamps manualmente.

## Producción

- `n8n_push_workflow_file` usa `publishIfActive=false`.
- Publicar es una acción separada y de alto riesgo.
- Después de cualquier mutación, verificar el resultado real leyendo nuevamente n8n.
