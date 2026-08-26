import { McpServer } from "@modelcontextprotocol/server";
import { serveStdio } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";

import dotenv from "dotenv";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

/* ============================================================
 * PUPUIA n8n MCP
 * VS Code / Codex -> MCP STDIO -> n8n Public REST API
 *
 * Safety model:
 * - Pull workflow to a local JSON file before editing.
 * - Local file stores optimistic-lock metadata in `_mcp`.
 * - Codex edits ONLY the `workflow` object.
 * - Push always uses publishIfActive=false (draft-first).
 * - Remote version is checked before every push.
 * - Snapshot is written before every remote mutation.
 * - Every PUT is followed by GET + structural verification.
 * - Publish/unpublish are separate tools with explicit confirmation.
 * - stdout is reserved for MCP. Use console.error() for diagnostics.
 * ============================================================ */

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, "..");
const WORKFLOWS_DIR = path.join(ROOT, "workflows");
const SNAPSHOTS_DIR = path.join(ROOT, "snapshots");

dotenv.config({ path: path.join(ROOT, ".env") });

const N8N_BASE_URL = String(process.env.N8N_BASE_URL || "")
  .trim()
  .replace(/\/+$/, "");
const N8N_API_KEY = String(process.env.N8N_API_KEY || "").trim();
const N8N_REQUEST_TIMEOUT_MS = Number(
  process.env.N8N_REQUEST_TIMEOUT_MS || 30000,
);

if (!N8N_BASE_URL) {
  throw new Error("Falta N8N_BASE_URL en .env");
}
if (!N8N_API_KEY) {
  throw new Error("Falta N8N_API_KEY en .env");
}
if (!/^https?:\/\//i.test(N8N_BASE_URL)) {
  throw new Error("N8N_BASE_URL debe comenzar con http:// o https://");
}

/* ============================================================
 * ERRORS / HTTP
 * ============================================================ */

class N8nHttpError extends Error {
  constructor(status, data, url) {
    const body =
      typeof data === "string" ? data : JSON.stringify(data ?? null);
    super(`Error n8n HTTP ${status}: ${body}`);
    this.name = "N8nHttpError";
    this.status = status;
    this.data = data;
    this.url = url;
  }
}

async function n8nRequest(endpoint, options = {}) {
  const method = options.method || "GET";
  const url = `${N8N_BASE_URL}${endpoint}`;
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(),
    Number.isFinite(N8N_REQUEST_TIMEOUT_MS)
      ? N8N_REQUEST_TIMEOUT_MS
      : 30000,
  );

  const requestOptions = {
    method,
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "X-N8N-API-KEY": N8N_API_KEY,
    },
    signal: controller.signal,
  };

  if (options.body !== undefined) {
    requestOptions.body = JSON.stringify(options.body);
  }

  try {
    const response = await fetch(url, requestOptions);
    const raw = await response.text();

    let data = null;
    if (raw) {
      try {
        data = JSON.parse(raw);
      } catch {
        data = raw;
      }
    }

    if (!response.ok) {
      throw new N8nHttpError(response.status, data, url);
    }

    return data;
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(
        `Timeout conectando con n8n después de ${N8N_REQUEST_TIMEOUT_MS} ms`,
      );
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/* ============================================================
 * MCP RESULT HELPERS
 * ============================================================ */

function mcpResult(data) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
  };
}

function mcpError(message, extra = {}) {
  return {
    isError: true,
    content: [
      {
        type: "text",
        text: JSON.stringify(
          {
            ok: false,
            error: message,
            ...extra,
          },
          null,
          2,
        ),
      },
    ],
  };
}

function errorToMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/* ============================================================
 * n8n PUBLIC API SANITIZERS
 *
 * Important: both workflow and node schemas are strict in the
 * public API. Never send a raw GET response back through POST/PUT.
 * ============================================================ */

const ALLOWED_WORKFLOW_SETTINGS = [
  "saveExecutionProgress",
  "saveManualExecutions",
  "saveDataErrorExecution",
  "saveDataSuccessExecution",
  "executionTimeout",
  "errorWorkflow",
  "timezone",
  "executionOrder",
  "callerPolicy",
  "callerIds",
  "timeSavedMode",
  "timeSavedPerExecution",
  "redactionPolicy",
  "availableInMCP",
  "customTelemetryTags",
];

const ALLOWED_NODE_FIELDS = [
  "id",
  "name",
  "webhookId",
  "disabled",
  "notesInFlow",
  "notes",
  "type",
  "typeVersion",
  "executeOnce",
  "alwaysOutputData",
  "retryOnFail",
  "maxTries",
  "waitBetweenTries",
  "continueOnFail",
  "onError",
  "position",
  "parameters",
  "credentials",
  "customTelemetryTags",
];

function sanitizeSettings(sourceSettings = {}) {
  const settings = {};
  const dropped = [];

  for (const [key, value] of Object.entries(sourceSettings || {})) {
    if (ALLOWED_WORKFLOW_SETTINGS.includes(key)) {
      settings[key] = value;
    } else {
      dropped.push(key);
    }
  }

  if (dropped.length > 0) {
    console.error(
      "[sanitizeSettings] Propiedades omitidas:",
      dropped.join(", "),
    );
  }

  return settings;
}

function sanitizeNode(node) {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return node;
  }

  const sanitized = {};
  const dropped = [];

  for (const [key, value] of Object.entries(node)) {
    if (ALLOWED_NODE_FIELDS.includes(key)) {
      sanitized[key] = value;
    } else {
      dropped.push(key);
    }
  }

  if (dropped.length > 0) {
    console.error(
      `[sanitizeNode:${node.name || "sin nombre"}] Propiedades omitidas:`,
      dropped.join(", "),
    );
  }

  return sanitized;
}

function sanitizeWorkflow(workflow, options = {}) {
  const {
    includeStaticData = false,
    forceAvailableInMCP = undefined,
  } = options;

  const settings = sanitizeSettings(workflow?.settings || {});

  if (forceAvailableInMCP !== undefined) {
    settings.availableInMCP = Boolean(forceAvailableInMCP);
  }

  const sanitized = {
    name: workflow?.name,
    nodes: Array.isArray(workflow?.nodes)
      ? workflow.nodes.map(sanitizeNode)
      : [],
    connections:
      workflow?.connections &&
      typeof workflow.connections === "object" &&
      !Array.isArray(workflow.connections)
        ? workflow.connections
        : {},
    settings,
  };

  if (typeof workflow?.description === "string") {
    sanitized.description = workflow.description;
  }

  if (Array.isArray(workflow?.nodeGroups)) {
    sanitized.nodeGroups = workflow.nodeGroups;
  }

  if (workflow?.pinData !== undefined) {
    sanitized.pinData = workflow.pinData;
  }

  if (includeStaticData && workflow?.staticData !== undefined) {
    sanitized.staticData = workflow.staticData;
  }

  return sanitized;
}

/* ============================================================
 * VALIDATION
 * ============================================================ */

function collectConnectionTargets(value, targets = []) {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectConnectionTargets(item, targets);
    }
    return targets;
  }

  if (value && typeof value === "object") {
    if (typeof value.node === "string") {
      targets.push(value.node);
    }
    for (const child of Object.values(value)) {
      collectConnectionTargets(child, targets);
    }
  }

  return targets;
}

function validateWorkflow(workflow) {
  const errors = [];
  const warnings = [];

  if (
    typeof workflow?.name !== "string" ||
    workflow.name.trim().length === 0
  ) {
    errors.push("El workflow necesita un name no vacío.");
  }

  if (!Array.isArray(workflow?.nodes)) {
    errors.push("nodes debe ser un array.");
    return {
      valid: false,
      errors,
      warnings,
      stats: { nodes: 0, connectionSources: 0 },
    };
  }

  if (
    !workflow?.connections ||
    typeof workflow.connections !== "object" ||
    Array.isArray(workflow.connections)
  ) {
    errors.push("connections debe ser un objeto.");
  }

  if (
    !workflow?.settings ||
    typeof workflow.settings !== "object" ||
    Array.isArray(workflow.settings)
  ) {
    errors.push("settings debe ser un objeto.");
  }

  const names = new Set();
  const ids = new Set();

  for (const node of workflow.nodes) {
    if (!node || typeof node !== "object" || Array.isArray(node)) {
      errors.push("Existe un nodo inválido.");
      continue;
    }

    if (typeof node.name !== "string" || !node.name.trim()) {
      errors.push("Existe un nodo sin name válido.");
    } else if (names.has(node.name)) {
      errors.push(`Nombre de nodo duplicado: ${node.name}`);
    } else {
      names.add(node.name);
    }

    if (node.id === undefined || node.id === null || node.id === "") {
      warnings.push(`Nodo "${node.name || "sin nombre"}" sin id.`);
    } else if (ids.has(String(node.id))) {
      errors.push(`ID de nodo duplicado: ${node.id}`);
    } else {
      ids.add(String(node.id));
    }

    if (typeof node.type !== "string" || !node.type.trim()) {
      errors.push(`Nodo "${node.name || "sin nombre"}" sin type.`);
    }

    if (
      !Array.isArray(node.position) ||
      node.position.length !== 2 ||
      node.position.some((value) => typeof value !== "number")
    ) {
      warnings.push(
        `Nodo "${node.name || "sin nombre"}" tiene position inválida.`,
      );
    }

    if (
      node.parameters === undefined ||
      typeof node.parameters !== "object" ||
      node.parameters === null ||
      Array.isArray(node.parameters)
    ) {
      warnings.push(
        `Nodo "${node.name || "sin nombre"}" no tiene parameters como objeto.`,
      );
    }
  }

  const connections =
    workflow?.connections &&
    typeof workflow.connections === "object" &&
    !Array.isArray(workflow.connections)
      ? workflow.connections
      : {};

  for (const sourceName of Object.keys(connections)) {
    if (!names.has(sourceName)) {
      errors.push(
        `connections contiene un nodo origen inexistente: ${sourceName}`,
      );
    }
  }

  for (const targetName of collectConnectionTargets(connections)) {
    if (!names.has(targetName)) {
      errors.push(
        `Una conexión apunta a un nodo inexistente: ${targetName}`,
      );
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    stats: {
      nodes: workflow.nodes.length,
      connectionSources: Object.keys(connections).length,
    },
  };
}

/* ============================================================
 * COMPARISON / CONCURRENCY
 * ============================================================ */

function isSubset(expected, actual) {
  if (expected === actual) {
    return true;
  }

  if (Array.isArray(expected)) {
    return (
      Array.isArray(actual) &&
      expected.length === actual.length &&
      expected.every((item, index) => isSubset(item, actual[index]))
    );
  }

  if (expected && typeof expected === "object") {
    if (!actual || typeof actual !== "object") {
      return false;
    }

    return Object.entries(expected).every(([key, value]) =>
      isSubset(value, actual[key]),
    );
  }

  return false;
}

function stableObject(value) {
  if (Array.isArray(value)) {
    return value.map(stableObject);
  }
  if (value && typeof value === "object") {
    return Object.keys(value)
      .sort()
      .reduce((acc, key) => {
        acc[key] = stableObject(value[key]);
        return acc;
      }, {});
  }
  return value;
}

function structurallyEqual(a, b) {
  return (
    JSON.stringify(stableObject(a)) ===
    JSON.stringify(stableObject(b))
  );
}

function assertVersionMatch(localMeta, remote) {
  const expectedVersion = localMeta?.sourceVersionId;
  const remoteVersion = remote?.versionId;

  if (!expectedVersion) {
    throw new Error(
      "El archivo local no tiene _mcp.sourceVersionId. Volvé a hacer pull antes de guardar.",
    );
  }

  if (!remoteVersion) {
    throw new Error(
      "n8n no devolvió versionId. No se puede aplicar control optimista de concurrencia.",
    );
  }

  if (expectedVersion !== remoteVersion) {
    throw new Error(
      [
        "CONFLICTO DE VERSIÓN: el workflow cambió en n8n después del último pull.",
        `Versión local esperada: ${expectedVersion}`,
        `Versión remota actual: ${remoteVersion}`,
        "No se sobrescribió nada. Hacé pull nuevamente y reconciliá los cambios.",
      ].join("\n"),
    );
  }
}

/* ============================================================
 * LOCAL FILES
 * ============================================================ */

async function ensureDirectories() {
  await Promise.all([
    fs.mkdir(WORKFLOWS_DIR, { recursive: true }),
    fs.mkdir(SNAPSHOTS_DIR, { recursive: true }),
  ]);
}

function slugify(value) {
  return String(value || "workflow")
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100)
    .toLowerCase();
}

function safeWorkflowFileName(fileName) {
  const clean = String(fileName || "").trim();

  if (!clean) {
    throw new Error("fileName no puede estar vacío.");
  }

  if (
    clean !== path.basename(clean) ||
    clean.includes("..") ||
    clean.includes("/") ||
    clean.includes("\\")
  ) {
    throw new Error(
      "fileName debe ser solamente un nombre de archivo dentro de workflows/.",
    );
  }

  return clean.toLowerCase().endsWith(".json") ? clean : `${clean}.json`;
}

function workflowFilePath(fileName) {
  return path.join(WORKFLOWS_DIR, safeWorkflowFileName(fileName));
}

async function readJsonFile(filePath) {
  let raw;
  try {
    raw = await fs.readFile(filePath, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") {
      throw new Error(`Archivo no encontrado: ${filePath}`);
    }
    throw error;
  }

  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new Error(
      `JSON inválido en ${filePath}: ${errorToMessage(error)}`,
    );
  }
}

async function writeJsonFile(filePath, data) {
  await fs.writeFile(
    filePath,
    `${JSON.stringify(data, null, 2)}\n`,
    "utf8",
  );
}

function makeLocalDocument(remoteWorkflow) {
  return {
    _mcp: {
      sourceId: remoteWorkflow.id,
      sourceVersionId: remoteWorkflow.versionId,
      sourceUpdatedAt: remoteWorkflow.updatedAt ?? null,
      sourceActive: Boolean(remoteWorkflow.active),
      pulledAt: new Date().toISOString(),
    },
    workflow: sanitizeWorkflow(remoteWorkflow, {
      includeStaticData: false,
    }),
  };
}

function validateLocalDocument(document) {
  const errors = [];

  if (!document || typeof document !== "object" || Array.isArray(document)) {
    errors.push("El archivo debe contener un objeto JSON.");
    return { valid: false, errors, warnings: [] };
  }

  if (
    !document.workflow ||
    typeof document.workflow !== "object" ||
    Array.isArray(document.workflow)
  ) {
    errors.push("Falta el objeto workflow.");
    return { valid: false, errors, warnings: [] };
  }

  const workflowValidation = validateWorkflow(
    sanitizeWorkflow(document.workflow, {
      includeStaticData: false,
    }),
  );

  return {
    valid: errors.length === 0 && workflowValidation.valid,
    errors: [...errors, ...workflowValidation.errors],
    warnings: workflowValidation.warnings,
    stats: workflowValidation.stats,
    sourceId: document?._mcp?.sourceId ?? null,
    sourceVersionId: document?._mcp?.sourceVersionId ?? null,
  };
}

async function updateLocalMetadata(
  filePath,
  document,
  remoteWorkflow,
  extra = {},
) {
  document._mcp = {
    ...(document._mcp || {}),
    sourceId: remoteWorkflow.id,
    sourceVersionId: remoteWorkflow.versionId,
    sourceUpdatedAt: remoteWorkflow.updatedAt ?? null,
    sourceActive: Boolean(remoteWorkflow.active),
    syncedAt: new Date().toISOString(),
    ...extra,
  };

  await writeJsonFile(filePath, document);
}

/* ============================================================
 * SNAPSHOTS
 * ============================================================ */

async function saveSnapshot(remoteWorkflow, label = "before-change") {
  const workflowId = String(remoteWorkflow?.id || "unknown");
  const folder = path.join(SNAPSHOTS_DIR, workflowId);
  await fs.mkdir(folder, { recursive: true });

  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, "-");

  const fileName = `${timestamp}__${slugify(label)}.json`;
  const fullPath = path.join(folder, fileName);

  await writeJsonFile(fullPath, remoteWorkflow);

  return {
    workflowId,
    fileName,
    fullPath,
  };
}

/* ============================================================
 * WORKFLOW API HELPERS
 * ============================================================ */

async function getWorkflow(id) {
  return n8nRequest(`/workflows/${encodeURIComponent(id)}`);
}

async function listAllWorkflows({
  active,
  maxPages = 10,
} = {}) {
  const workflows = [];
  let cursor = null;
  let page = 0;

  do {
    const params = new URLSearchParams();
    params.set("limit", "100");

    if (active !== undefined) {
      params.set("active", String(active));
    }
    if (cursor) {
      params.set("cursor", cursor);
    }

    const response = await n8nRequest(`/workflows?${params.toString()}`);
    const data = Array.isArray(response) ? response : response?.data || [];

    workflows.push(...data);
    cursor = Array.isArray(response) ? null : response?.nextCursor || null;
    page += 1;
  } while (cursor && page < maxPages);

  return {
    workflows,
    nextCursor: cursor,
    pagesRead: page,
  };
}

async function createWorkflow(candidate) {
  return n8nRequest("/workflows", {
    method: "POST",
    body: candidate,
  });
}

async function updateWorkflowAsDraft(id, candidate, currentRemote) {
  try {
    return await n8nRequest(
      `/workflows/${encodeURIComponent(id)}?publishIfActive=false`,
      {
        method: "PUT",
        body: candidate,
      },
    );
  } catch (error) {
    /*
     * Compatibilidad conservadora con versiones de n8n que todavía
     * no acepten publishIfActive=false:
     *
     * - Si el workflow está INACTIVO, es seguro reintentar el PUT sin
     *   el parámetro porque no existe una versión publicada que pueda
     *   cambiar accidentalmente.
     * - Si está ACTIVO, NO hacemos fallback: un PUT tradicional podría
     *   republicar automáticamente y tocar producción.
     */
    if (
      currentRemote?.active === false &&
      error instanceof N8nHttpError &&
      (error.status === 400 || error.status === 404)
    ) {
      console.error(
        "[update] publishIfActive=false fue rechazado en workflow inactivo; reintentando PUT compatible sin auto-publication risk.",
      );

      return n8nRequest(
        `/workflows/${encodeURIComponent(id)}`,
        {
          method: "PUT",
          body: candidate,
        },
      );
    }

    if (
      currentRemote?.active === true &&
      error instanceof N8nHttpError &&
      (error.status === 400 || error.status === 404)
    ) {
      throw new Error(
        [
          "La instancia rechazó el update draft-safe con publishIfActive=false.",
          "Por seguridad NO se reintentó un PUT tradicional sobre un workflow activo.",
          "Trabajá sobre un clon inactivo o actualizá n8n antes de guardar directamente sobre un workflow publicado.",
          `Detalle original: ${error.message}`,
        ].join("\n"),
      );
    }

    throw error;
  }
}

async function publishWorkflowCompat(id, versionId) {
  try {
    return await n8nRequest(
      `/workflows/${encodeURIComponent(id)}/publish`,
      {
        method: "POST",
        body: versionId ? { versionId } : {},
      },
    );
  } catch (error) {
    if (!(error instanceof N8nHttpError) || error.status !== 404) {
      throw error;
    }

    console.error(
      "[publish] /publish no disponible. Usando endpoint compatible /activate.",
    );

    return n8nRequest(
      `/workflows/${encodeURIComponent(id)}/activate`,
      {
        method: "POST",
        body: versionId ? { versionId } : {},
      },
    );
  }
}

async function unpublishWorkflowCompat(id) {
  try {
    return await n8nRequest(
      `/workflows/${encodeURIComponent(id)}/unpublish`,
      {
        method: "POST",
        body: {},
      },
    );
  } catch (error) {
    if (!(error instanceof N8nHttpError) || error.status !== 404) {
      throw error;
    }

    console.error(
      "[unpublish] /unpublish no disponible. Usando endpoint compatible /deactivate.",
    );

    return n8nRequest(
      `/workflows/${encodeURIComponent(id)}/deactivate`,
      {
        method: "POST",
        body: {},
      },
    );
  }
}

function buildCandidateForUpdate(localWorkflow, currentRemote) {
  const candidate = sanitizeWorkflow(localWorkflow, {
    includeStaticData: false,
  });

  // staticData es runtime state. No se versiona/editan desde VS Code,
  // pero se conserva al actualizar el workflow existente.
  if (currentRemote?.staticData !== undefined) {
    candidate.staticData = currentRemote.staticData;
  }

  return candidate;
}

function compareCandidateWithRemote(candidate, remote) {
  /*
   * staticData es estado de runtime y puede cambiar por una ejecución
   * entre PUT y GET. Lo preservamos al escribir, pero NO lo usamos como
   * criterio de igualdad para evitar falsos negativos.
   */
  const expectedWritable = sanitizeWorkflow(candidate, {
    includeStaticData: false,
  });
  const remoteWritable = sanitizeWorkflow(remote, {
    includeStaticData: false,
  });

  return isSubset(expectedWritable, remoteWritable);
}

/* ============================================================
 * ZOD SCHEMAS
 * ============================================================ */

const ExecutionStatusSchema = z.enum([
  "canceled",
  "crashed",
  "error",
  "new",
  "running",
  "success",
  "unknown",
  "waiting",
]);

/* ============================================================
 * MCP SERVER
 * ============================================================ */

const SERVER_INSTRUCTIONS = [
  "n8n production safety: always pull a workflow before editing it.",
  "Edit only the `workflow` object inside workflows/*.json; never modify `_mcp` manually.",
  "Validate the local workflow file before push.",
  "Push saves a draft with publishIfActive=false and never intentionally publishes.",
  "If a version conflict is reported, pull again and reconcile; never overwrite blindly.",
  "Never publish or unpublish unless the user explicitly requests that production-state change.",
  "Prefer local workflow files for substantial code changes instead of passing large workflow JSON through tool arguments.",
].join(" ");

function createServer() {
  const server = new McpServer(
    {
      name: "pupuia-n8n",
      version: "2.0.0",
    },
    {
      instructions: SERVER_INSTRUCTIONS,
    },
  );

  /* ----------------------------------------------------------
   * STATUS
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_status",
    {
      description:
        "Comprueba conectividad con la API de n8n sin exponer la API key.",
      inputSchema: z.object({}),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async () => {
      try {
        const response = await n8nRequest("/workflows?limit=1");
        const count = Array.isArray(response)
          ? response.length
          : (response?.data || []).length;

        return mcpResult({
          ok: true,
          baseUrl: N8N_BASE_URL,
          reachable: true,
          sampleCount: count,
          workflowsDirectory: WORKFLOWS_DIR,
          snapshotsDirectory: SNAPSHOTS_DIR,
        });
      } catch (error) {
        return mcpError(errorToMessage(error), {
          baseUrl: N8N_BASE_URL,
          reachable: false,
        });
      }
    },
  );

  /* ----------------------------------------------------------
   * LIST WORKFLOWS
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_list_workflows",
    {
      description:
        "Lista workflows de n8n y permite filtrar localmente por texto del nombre.",
      inputSchema: z.object({
        query: z.string().optional(),
        active: z.boolean().optional(),
        maxPages: z.number().int().min(1).max(25).default(10),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ query, active, maxPages }) => {
      try {
        const { workflows, nextCursor, pagesRead } =
          await listAllWorkflows({
            active,
            maxPages,
          });

        const normalizedQuery = String(query || "").trim().toLowerCase();

        const filtered = normalizedQuery
          ? workflows.filter((workflow) =>
              String(workflow.name || "")
                .toLowerCase()
                .includes(normalizedQuery),
            )
          : workflows;

        return mcpResult({
          ok: true,
          count: filtered.length,
          pagesRead,
          truncated: Boolean(nextCursor),
          workflows: filtered.map((workflow) => ({
            id: workflow.id,
            name: workflow.name,
            active: workflow.active,
            isArchived: workflow.isArchived,
            versionId: workflow.versionId,
            updatedAt: workflow.updatedAt,
          })),
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * GET WORKFLOW
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_get_workflow",
    {
      description:
        "Obtiene el JSON remoto completo de un workflow. Para editarlo, preferí n8n_pull_workflow.",
      inputSchema: z.object({
        id: z.string().min(1),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id }) => {
      try {
        return mcpResult(await getWorkflow(id));
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * PULL TO LOCAL FILE
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_pull_workflow",
    {
      description:
        "Descarga un workflow de n8n a workflows/*.json para editarlo desde VS Code. No modifica n8n.",
      inputSchema: z.object({
        id: z.string().min(1),
        fileName: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ id, fileName }) => {
      try {
        const remote = await getWorkflow(id);
        const resolvedFileName = safeWorkflowFileName(
          fileName ||
            `${slugify(remote.name)}__${slugify(remote.id)}.json`,
        );
        const fullPath = workflowFilePath(resolvedFileName);
        const document = makeLocalDocument(remote);

        await writeJsonFile(fullPath, document);

        return mcpResult({
          ok: true,
          message:
            "Workflow descargado. Editá solamente el objeto `workflow`; no modifiques `_mcp`.",
          fileName: resolvedFileName,
          fullPath,
          sourceId: remote.id,
          sourceVersionId: remote.versionId,
          active: remote.active,
          workflowName: remote.name,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * VALIDATE LOCAL FILE
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_validate_workflow_file",
    {
      description:
        "Valida un archivo workflows/*.json antes de enviarlo a n8n.",
      inputSchema: z.object({
        fileName: z.string().min(1),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ fileName }) => {
      try {
        const fullPath = workflowFilePath(fileName);
        const document = await readJsonFile(fullPath);
        const validation = validateLocalDocument(document);

        return mcpResult({
          ok: validation.valid,
          fileName: safeWorkflowFileName(fileName),
          fullPath,
          ...validation,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * CLONE REMOTE WORKFLOW
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_clone_workflow",
    {
      description:
        "Crea un clon INACTIVO de un workflow remoto, lo verifica y opcionalmente lo guarda también en workflows/.",
      inputSchema: z.object({
        id: z.string().min(1),
        newName: z.string().min(1),
        writeLocalCopy: z.boolean().default(true),
        confirm: z.literal("CREATE_CLONE"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id, newName, writeLocalCopy }) => {
      try {
        const source = await getWorkflow(id);

        const candidate = sanitizeWorkflow(source, {
          includeStaticData: false,
          forceAvailableInMCP: false,
        });
        candidate.name = newName;

        const validation = validateWorkflow(candidate);
        if (!validation.valid) {
          return mcpError(
            "El workflow fuente no supera la validación. No se creó ningún clon.",
            validation,
          );
        }

        const created = await createWorkflow(candidate);
        if (!created?.id) {
          return mcpError(
            "n8n respondió al POST pero no devolvió un ID.",
            { response: created },
          );
        }

        const fetched = await getWorkflow(created.id);

        if (fetched.active === true) {
          return mcpError(
            "PELIGRO: el clon apareció activo. Revisalo inmediatamente en n8n.",
            {
              cloneId: fetched.id,
              cloneName: fetched.name,
            },
          );
        }

        if (!compareCandidateWithRemote(candidate, fetched)) {
          return mcpError(
            "El clon fue creado pero la verificación posterior no coincide con el candidato.",
            {
              cloneId: fetched.id,
              cloneName: fetched.name,
            },
          );
        }

        let localFile = null;

        if (writeLocalCopy) {
          const localName = safeWorkflowFileName(
            `${slugify(fetched.name)}__${slugify(fetched.id)}.json`,
          );
          const fullPath = workflowFilePath(localName);
          await writeJsonFile(fullPath, makeLocalDocument(fetched));
          localFile = {
            fileName: localName,
            fullPath,
          };
        }

        return mcpResult({
          ok: true,
          message: "Clon inactivo creado y verificado.",
          original: {
            id: source.id,
            name: source.name,
            active: source.active,
          },
          clone: {
            id: fetched.id,
            name: fetched.name,
            active: fetched.active,
            versionId: fetched.versionId,
          },
          localFile,
          validation,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * CREATE FROM LOCAL FILE
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_create_from_file",
    {
      description:
        "Crea un workflow nuevo desde workflows/*.json. El workflow nuevo debe quedar INACTIVO y availableInMCP=false.",
      inputSchema: z.object({
        fileName: z.string().min(1),
        confirm: z.literal("CREATE_INACTIVE"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ fileName }) => {
      try {
        const fullPath = workflowFilePath(fileName);
        const document = await readJsonFile(fullPath);

        const candidate = sanitizeWorkflow(document.workflow, {
          includeStaticData: false,
          forceAvailableInMCP: false,
        });

        const validation = validateWorkflow(candidate);
        if (!validation.valid) {
          return mcpError(
            "El archivo no supera la validación.",
            validation,
          );
        }

        const created = await createWorkflow(candidate);
        if (!created?.id) {
          return mcpError(
            "n8n respondió al POST pero no devolvió ID.",
            { response: created },
          );
        }

        const fetched = await getWorkflow(created.id);

        if (fetched.active === true) {
          return mcpError(
            "PELIGRO: el workflow nuevo aparece activo.",
            {
              workflowId: fetched.id,
              workflowName: fetched.name,
            },
          );
        }

        if (!compareCandidateWithRemote(candidate, fetched)) {
          return mcpError(
            "El workflow fue creado, pero el GET posterior no coincide con el candidato.",
            {
              workflowId: fetched.id,
            },
          );
        }

        await updateLocalMetadata(fullPath, document, fetched, {
          createdFromFileAt: new Date().toISOString(),
        });

        return mcpResult({
          ok: true,
          message: "Workflow nuevo creado e inactivo.",
          id: fetched.id,
          name: fetched.name,
          active: fetched.active,
          versionId: fetched.versionId,
          fileName: safeWorkflowFileName(fileName),
          validation,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * PUSH LOCAL FILE AS DRAFT
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_push_workflow_file",
    {
      description:
        "Guarda un archivo local sobre su workflow remoto usando publishIfActive=false. Hace control de versión, snapshot, validación y GET posterior. No publica intencionalmente.",
      inputSchema: z.object({
        fileName: z.string().min(1),
        allowSettingsChanges: z.boolean().default(false),
        confirm: z.literal("SAVE_DRAFT"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ fileName, allowSettingsChanges }) => {
      try {
        const fullPath = workflowFilePath(fileName);
        const document = await readJsonFile(fullPath);

        const localValidation = validateLocalDocument(document);
        if (!localValidation.valid) {
          return mcpError(
            "El archivo local no supera la validación. No se envió nada a n8n.",
            localValidation,
          );
        }

        const id = document?._mcp?.sourceId;
        if (!id) {
          return mcpError(
            "El archivo no tiene _mcp.sourceId. Usá n8n_create_from_file para crear uno nuevo o hacé pull de un workflow existente.",
          );
        }

        const current = await getWorkflow(id);
        assertVersionMatch(document._mcp, current);

        const candidate = buildCandidateForUpdate(
          document.workflow,
          current,
        );

        const validation = validateWorkflow(candidate);
        if (!validation.valid) {
          return mcpError(
            "El candidato saneado no supera la validación. No se realizó ningún PUT.",
            validation,
          );
        }

        const currentSettings = sanitizeSettings(current.settings || {});
        const candidateSettings = sanitizeSettings(
          candidate.settings || {},
        );
        const settingsChanged = !structurallyEqual(
          currentSettings,
          candidateSettings,
        );

        if (
          current.active === true &&
          settingsChanged &&
          !allowSettingsChanges
        ) {
          return mcpError(
            [
              "BLOQUEADO: el workflow está publicado y el archivo cambia settings.",
              "Los settings pueden tener impacto operativo.",
              "Revisá el diff y repetí con allowSettingsChanges=true sólo si ese cambio es intencional.",
            ].join("\n"),
            {
              workflowId: current.id,
              workflowName: current.name,
            },
          );
        }

        const snapshot = await saveSnapshot(
          current,
          "before-save-draft",
        );

        await updateWorkflowAsDraft(id, candidate, current);

        const after = await getWorkflow(id);

        if (!compareCandidateWithRemote(candidate, after)) {
          return mcpError(
            [
              "n8n respondió al PUT pero el GET posterior NO coincide con el candidato.",
              "La operación no se considera verificada.",
              "El snapshot previo quedó guardado para recuperación.",
            ].join("\n"),
            {
              workflowId: id,
              snapshot,
              verified: false,
            },
          );
        }

        await updateLocalMetadata(fullPath, document, after, {
          lastPushMode: "draft",
          lastPushVerified: true,
        });

        return mcpResult({
          ok: true,
          message:
            "Workflow guardado y verificado. publishIfActive=false fue utilizado; no se solicitó publicación.",
          id: after.id,
          name: after.name,
          active: after.active,
          versionId: after.versionId,
          updatedAt: after.updatedAt,
          settingsChanged,
          snapshot,
          verified: true,
          validation,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * PUBLISH
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_publish_workflow",
    {
      description:
        "Publica explícitamente la versión actual de un workflow. Requiere versionId esperado y confirmación fuerte.",
      inputSchema: z.object({
        id: z.string().min(1),
        expectedVersionId: z.string().min(1),
        confirm: z.literal("PUBLISH_WORKFLOW"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id, expectedVersionId }) => {
      try {
        const current = await getWorkflow(id);

        if (current.versionId !== expectedVersionId) {
          return mcpError(
            "BLOQUEADO: expectedVersionId no coincide con la versión remota actual. Volvé a revisar antes de publicar.",
            {
              expectedVersionId,
              currentVersionId: current.versionId,
            },
          );
        }

        const snapshot = await saveSnapshot(
          current,
          "before-publish",
        );

        await publishWorkflowCompat(id, expectedVersionId);
        const after = await getWorkflow(id);

        if (after.active !== true) {
          return mcpError(
            "La API respondió, pero el workflow no aparece publicado/activo en el GET posterior.",
            {
              workflowId: id,
              snapshot,
              active: after.active,
              versionId: after.versionId,
            },
          );
        }

        return mcpResult({
          ok: true,
          message:
            "Solicitud de publicación realizada y estado activo verificado. Revisá producción si el cambio es crítico.",
          id: after.id,
          name: after.name,
          active: after.active,
          versionId: after.versionId,
          snapshot,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * UNPUBLISH
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_unpublish_workflow",
    {
      description:
        "Despublica/desactiva explícitamente un workflow. Requiere confirmación fuerte.",
      inputSchema: z.object({
        id: z.string().min(1),
        expectedVersionId: z.string().min(1),
        confirm: z.literal("UNPUBLISH_WORKFLOW"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ id, expectedVersionId }) => {
      try {
        const current = await getWorkflow(id);

        if (current.versionId !== expectedVersionId) {
          return mcpError(
            "BLOQUEADO: expectedVersionId no coincide con la versión remota actual.",
            {
              expectedVersionId,
              currentVersionId: current.versionId,
            },
          );
        }

        const snapshot = await saveSnapshot(
          current,
          "before-unpublish",
        );

        await unpublishWorkflowCompat(id);
        const after = await getWorkflow(id);

        if (after.active !== false) {
          return mcpError(
            "La API respondió, pero el workflow continúa apareciendo activo en el GET posterior.",
            {
              workflowId: id,
              snapshot,
              active: after.active,
            },
          );
        }

        return mcpResult({
          ok: true,
          message: "Workflow despublicado/desactivado y verificado.",
          id: after.id,
          name: after.name,
          active: after.active,
          versionId: after.versionId,
          snapshot,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * EXECUTIONS LIST
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_list_executions",
    {
      description:
        "Lista ejecuciones de n8n para diagnosticar workflows. Por defecto no incluye payload completo.",
      inputSchema: z.object({
        workflowId: z.string().optional(),
        status: ExecutionStatusSchema.optional(),
        limit: z.number().int().min(1).max(100).default(20),
        includeData: z.boolean().default(false),
        redactExecutionData: z.boolean().default(true),
        startedAfter: z.string().optional(),
        startedBefore: z.string().optional(),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      workflowId,
      status,
      limit,
      includeData,
      redactExecutionData,
      startedAfter,
      startedBefore,
    }) => {
      try {
        const params = new URLSearchParams();
        params.set("limit", String(limit));
        params.set("includeData", String(includeData));
        params.set(
          "redactExecutionData",
          String(redactExecutionData),
        );

        if (workflowId) {
          params.set("workflowId", workflowId);
        }
        if (status) {
          params.set("status", status);
        }
        if (startedAfter) {
          params.set("startedAfter", startedAfter);
        }
        if (startedBefore) {
          params.set("startedBefore", startedBefore);
        }

        const response = await n8nRequest(
          `/executions?${params.toString()}`,
        );

        return mcpResult({
          ok: true,
          response,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * EXECUTION GET
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_get_execution",
    {
      description:
        "Obtiene una ejecución específica. Por defecto incluye data pero pide redacción de datos sensibles a n8n.",
      inputSchema: z.object({
        id: z.union([z.string().min(1), z.number().int().positive()]),
        includeData: z.boolean().default(true),
        redactExecutionData: z.boolean().default(true),
        ignoreDataSizeLimit: z.boolean().default(false),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({
      id,
      includeData,
      redactExecutionData,
      ignoreDataSizeLimit,
    }) => {
      try {
        const params = new URLSearchParams();
        params.set("includeData", String(includeData));
        params.set(
          "redactExecutionData",
          String(redactExecutionData),
        );
        params.set(
          "ignoreDataSizeLimit",
          String(ignoreDataSizeLimit),
        );

        const response = await n8nRequest(
          `/executions/${encodeURIComponent(String(id))}?${params.toString()}`,
        );

        return mcpResult({
          ok: true,
          response,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * SNAPSHOT LIST
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_list_snapshots",
    {
      description:
        "Lista snapshots locales guardados antes de cambios de un workflow.",
      inputSchema: z.object({
        workflowId: z.string().min(1),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ workflowId }) => {
      try {
        const folder = path.join(
          SNAPSHOTS_DIR,
          safeWorkflowFileName(`${workflowId}.json`).replace(/\.json$/i, ""),
        );

        let entries = [];
        try {
          entries = await fs.readdir(folder, {
            withFileTypes: true,
          });
        } catch (error) {
          if (error?.code !== "ENOENT") {
            throw error;
          }
        }

        const files = entries
          .filter((entry) => entry.isFile() && entry.name.endsWith(".json"))
          .map((entry) => entry.name)
          .sort()
          .reverse();

        return mcpResult({
          ok: true,
          workflowId,
          folder,
          count: files.length,
          files,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  /* ----------------------------------------------------------
   * RESTORE SNAPSHOT AS DRAFT
   * ---------------------------------------------------------- */
  server.registerTool(
    "n8n_restore_snapshot",
    {
      description:
        "Restaura un snapshot local sobre el workflow remoto como DRAFT, con snapshot previo, control de versión y verificación. No publica.",
      inputSchema: z.object({
        workflowId: z.string().min(1),
        snapshotFileName: z.string().min(1),
        expectedCurrentVersionId: z.string().min(1),
        confirm: z.literal("RESTORE_DRAFT"),
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({
      workflowId,
      snapshotFileName,
      expectedCurrentVersionId,
    }) => {
      try {
        const safeSnapshot = safeWorkflowFileName(snapshotFileName);
        const folder = path.join(SNAPSHOTS_DIR, workflowId);
        const snapshotPath = path.join(folder, safeSnapshot);

        const snapshotRemote = await readJsonFile(snapshotPath);
        const current = await getWorkflow(workflowId);

        if (current.versionId !== expectedCurrentVersionId) {
          return mcpError(
            "BLOQUEADO: la versión remota actual no coincide con expectedCurrentVersionId.",
            {
              expectedCurrentVersionId,
              currentVersionId: current.versionId,
            },
          );
        }

        const candidate = sanitizeWorkflow(snapshotRemote, {
          includeStaticData: false,
        });

        if (current.staticData !== undefined) {
          candidate.staticData = current.staticData;
        }

        const validation = validateWorkflow(candidate);
        if (!validation.valid) {
          return mcpError(
            "El snapshot no se puede convertir en un workflow válido para restaurar.",
            validation,
          );
        }

        const safetySnapshot = await saveSnapshot(
          current,
          "before-restore",
        );

        await updateWorkflowAsDraft(
          workflowId,
          candidate,
          current,
        );
        const after = await getWorkflow(workflowId);

        if (!compareCandidateWithRemote(candidate, after)) {
          return mcpError(
            "n8n respondió al restore, pero el GET posterior no coincide.",
            {
              workflowId,
              safetySnapshot,
              verified: false,
            },
          );
        }

        return mcpResult({
          ok: true,
          message:
            "Snapshot restaurado como draft y verificado. No se solicitó publicación.",
          workflowId,
          name: after.name,
          active: after.active,
          versionId: after.versionId,
          restoredFrom: snapshotPath,
          safetySnapshot,
          verified: true,
        });
      } catch (error) {
        return mcpError(errorToMessage(error));
      }
    },
  );

  return server;
}

/* ============================================================
 * START
 * ============================================================ */

await ensureDirectories();

// Never console.log() in a STDIO MCP server.
console.error(
  `Pupuia n8n MCP v2 iniciado por STDIO -> ${N8N_BASE_URL}`,
);

serveStdio(createServer);
