import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { chmodSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import {
  type PostkitRequestParams,
  PREMIERE_SELECTION_UPDATE,
  type PremiereDestination,
  type PremiereHandoff,
  type PremiereProject,
  type PremiereStatus,
} from "@postkit/media/rpc";

import { checkMediaFile, premiereFiles } from "./premiere-output.js";
import { isPluginVersion } from "./premiere-release.js";

const IPV4_LOOPBACK = "127.0.0.1";
const PORT = 47831;
const PANEL_TIMEOUT = 7500;
const IMPORT_TIMEOUT = 45000;
const MAX_FILES = 100;
const HANDOFF_TOOLS: PremiereHandoff["tool"][] = [
  "transcribe",
  "vocal-separator",
  "hdr-to-sdr",
  "audio-cleanup",
];

type Pairing = { key: string; paired: boolean; pluginVersion?: string };
type HandoffResult = PostkitRequestParams<"finishPremiereHandoff">;
type ImportRequest = {
  id: string;
  projectId: string;
  filePaths: string[];
  destination: PremiereDestination;
  timeline?: boolean;
};

const timelineUpdate = "Update the plugin in PostKit Settings → Premiere Pro to use the timeline.";

type ExportRequest = {
  id: string;
  kind: "export";
  projectId: string;
  sequenceId: string;
  outputPath: string;
  presetPath: string;
  scope?: "timeline" | "selected";
  selectionFingerprint?: string;
};

interface PendingRequest {
  request: ImportRequest | ExportRequest;
  delivered: boolean;
  finish: (error?: string, warning?: string, confirmed?: boolean) => void;
}

interface BridgeOptions {
  configPath: string;
  onStatus: (status: PremiereStatus) => void;
  onHandoff: (handoff: PremiereHandoff) => void;
  port?: number;
  workflows?: {
    panel: () => {
      items: { id: string; name: string; selectionOnly?: boolean }[];
      busy: boolean;
      message: string;
    };
    start: (
      id: string,
      projectId: string,
      sequenceId: string,
      selectionFingerprint?: string,
    ) => void;
  };
}

function readProject(value: unknown): PremiereProject {
  const project = value as Partial<PremiereProject> | null;
  if (
    typeof project?.id !== "string" ||
    !project.id.trim() ||
    project.id.length > 256 ||
    typeof project.name !== "string" ||
    !project.name.trim() ||
    project.name.length > 1024
  ) {
    throw new Error("Select an active Premiere Pro project.");
  }
  return { id: project.id, name: project.name };
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 256 * 1024) throw new Error("Request is too large.");
    chunks.push(chunk);
  }
  const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
  if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Expected JSON.");
  return body as Record<string, unknown>;
}

function tokensEqual(provided: string | undefined, expected: string): boolean {
  if (typeof provided !== "string") return false;
  const actualBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

// A delivered export can still be writing even if the desktop loses its reply.
// Its scratch directory must not be deleted until the host confirms it is done.
export class PremiereExportUnconfirmedError extends Error {}

export class PremiereExportCancelledError extends Error {
  constructor(readonly warning?: string) {
    super("Workflow cancelled.");
  }
}

export class PremiereBridge {
  private servers: Server[] = [];
  private pairing?: Pairing;
  private error?: string;
  private project: PremiereProject | null = null;
  private supportsTimeline = false;
  private supportsWorkflows = false;
  private sequence: PremiereProject | null = null;
  private supportsSelectionFingerprint = false;
  private selectionFingerprint?: string;
  private expiry?: ReturnType<typeof setTimeout>;
  private handoff?: { id: string; finish: (result: HandoffResult) => void };
  private pending = new Map<string, PendingRequest>();

  constructor(private readonly options: BridgeOptions) {}

  get status(): PremiereStatus {
    return {
      enabled: Boolean(this.pairing),
      paired: Boolean(this.pairing?.paired),
      pluginVersion: this.pairing?.pluginVersion,
      supportsTimeline: this.supportsTimeline,
      supportsWorkflows: this.supportsWorkflows,
      sequence: this.sequence,
      supportsSelectionFingerprint: this.supportsSelectionFingerprint,
      selectionFingerprint: this.selectionFingerprint,
      connected: Boolean(this.expiry),
      project: this.project,
      error: this.error,
    };
  }

  get pairingKey(): string {
    if (!this.pairing || !this.port) throw new Error("Enable Premiere Pro first.");
    return this.pairing.key;
  }

  get port(): number {
    return (this.servers[0]?.address() as AddressInfo | null)?.port ?? 0;
  }

  async restore(): Promise<void> {
    try {
      const saved = JSON.parse(readFileSync(this.options.configPath, "utf8"));
      if (typeof saved?.key === "string" && /^[a-f0-9]{32}$/.test(saved.key)) {
        this.pairing = {
          key: saved.key,
          paired: saved.paired === true,
          pluginVersion: isPluginVersion(saved.pluginVersion) ? saved.pluginVersion : undefined,
        };
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        this.error = "Could not load the Premiere Pro connection. Enable it to pair again.";
      }
    }
    if (this.pairing) await this.listen();
  }

  private savePairing(pairing: Pairing) {
    const tempPath = `${this.options.configPath}.tmp-${randomUUID()}`;
    try {
      writeFileSync(tempPath, JSON.stringify(pairing), { mode: 0o600, flag: "wx" });
      renameSync(tempPath, this.options.configPath);
      if (process.platform !== "win32") {
        chmodSync(this.options.configPath, 0o600);
      }
      this.pairing = pairing;
    } finally {
      rmSync(tempPath, { force: true });
    }
  }

  async setEnabled(enabled: boolean): Promise<PremiereStatus> {
    this.error = undefined;
    if (!enabled) {
      rmSync(this.options.configPath, { force: true });
      this.pairing = undefined;
      this.close();
    } else {
      if (!this.pairing) this.savePairing({ key: randomBytes(16).toString("hex"), paired: false });
      if (!this.servers.length) await this.listen();
    }
    return this.status;
  }

  private async listen() {
    // localhost may resolve to either family. Bind only the two loopback interfaces.
    let port = this.options.port ?? PORT;
    for (const host of [IPV4_LOOPBACK, "::1"]) {
      const server = createServer({ requestTimeout: 10000, headersTimeout: 10000 }, (req, res) => {
        void this.handle(req, res);
      });
      this.servers.push(server);
      await new Promise<void>((resolve) => {
        server.once("close", resolve);
        server.on("error", (err: NodeJS.ErrnoException) => {
          if (!this.servers.includes(server)) return resolve();
          if (host === "::1" && (err.code === "EADDRNOTAVAIL" || err.code === "EAFNOSUPPORT")) {
            // IPv6 is disabled on this machine.
            this.servers.pop();
          } else {
            this.error = `Could not listen on localhost:${port}. Close any app using that port and retry.`;
            this.close();
            this.options.onStatus(this.status);
          }
          resolve();
        });
        server.listen(port, host, resolve);
      });
      if (!this.servers.includes(server)) return;
      port = this.port; // Reuse the OS-assigned port when tests request port 0.
    }
  }

  close() {
    for (const server of this.servers) {
      server.close();
      server.closeAllConnections();
    }
    this.servers = [];
    this.disconnect();
    if (this.handoff)
      this.finishHandoff({ id: this.handoff.id, count: 0, error: "PostKit closed." });
  }

  private disconnect(keepDelivered = false) {
    clearTimeout(this.expiry);
    this.expiry = undefined;
    this.project = null;
    this.supportsTimeline = false;
    this.supportsWorkflows = false;
    this.sequence = null;
    this.supportsSelectionFingerprint = false;
    this.selectionFingerprint = undefined;
    for (const entry of this.pending.values()) {
      // Premiere can be busy indexing files and pause its polls during an import.
      if (keepDelivered && entry.delivered) continue;
      entry.finish("Premiere Pro disconnected. Check your project before sending again.");
    }
  }

  // An immediate sequence export blocks UXP polling. Preserve the connection
  // while the delivered render is pending. Its own timeout still applies.
  private armExpiry() {
    clearTimeout(this.expiry);
    this.expiry = setTimeout(() => {
      for (const entry of this.pending.values()) {
        if (entry.delivered && "kind" in entry.request) return this.armExpiry();
      }
      this.disconnect(true);
      this.options.onStatus(this.status);
    }, PANEL_TIMEOUT);
  }

  private poll(
    project: PremiereProject | null,
    reportedVersion: unknown,
    supportsTimeline: boolean,
    supportsWorkflows: boolean,
    sequence: PremiereProject | null,
    supportsSelectionFingerprint: boolean,
    selectionFingerprint?: string,
  ) {
    const pairing = this.pairing;
    const pluginVersion = isPluginVersion(reportedVersion)
      ? reportedVersion
      : pairing?.pluginVersion;
    const versionChanged = pluginVersion !== pairing?.pluginVersion;
    const changed =
      versionChanged ||
      this.supportsTimeline !== supportsTimeline ||
      this.supportsWorkflows !== supportsWorkflows ||
      this.sequence?.id !== sequence?.id ||
      this.sequence?.name !== sequence?.name ||
      this.supportsSelectionFingerprint !== supportsSelectionFingerprint ||
      this.selectionFingerprint !== selectionFingerprint ||
      !this.expiry ||
      this.project?.id !== project?.id ||
      this.project?.name !== project?.name;
    if (pairing && (!pairing.paired || versionChanged)) {
      this.savePairing({ ...pairing, paired: true, pluginVersion });
    }
    this.project = project;
    this.supportsTimeline = supportsTimeline;
    this.supportsWorkflows = supportsWorkflows;
    this.sequence = sequence;
    this.supportsSelectionFingerprint = supportsSelectionFingerprint;
    this.selectionFingerprint = supportsSelectionFingerprint ? selectionFingerprint : undefined;
    this.armExpiry();
    if (changed) this.options.onStatus(this.status);

    for (const entry of this.pending.values()) {
      // Deliver only once. A lost acknowledgement must never cause a second import.
      if (entry.delivered) continue;
      if (entry.request.projectId !== project?.id) {
        entry.finish("The active Premiere Pro project changed. Send again from PostKit.");
        continue;
      }
      // Older panels silently ignore extra fields. Never let one acknowledge a timeline edit.
      if ("kind" in entry.request) {
        if (entry.request.scope === "selected" && !supportsSelectionFingerprint) {
          entry.finish(PREMIERE_SELECTION_UPDATE);
          continue;
        }
        if (!supportsWorkflows || sequence?.id !== entry.request.sequenceId) {
          entry.finish(
            "The active Premiere Pro sequence or panel changed. Run the workflow again.",
          );
          continue;
        }
      } else if (entry.request.timeline && !supportsTimeline) {
        entry.finish(timelineUpdate);
        continue;
      }
      entry.delivered = true;
      return entry.request;
    }
    return null;
  }

  async send({
    projectId,
    output,
    destination,
    timeline,
  }: PostkitRequestParams<"sendToPremiere">): Promise<void> {
    if (!this.project || this.project.id !== projectId)
      throw new Error("Check the active Premiere Pro project.");
    const filePaths = await premiereFiles(output);
    // A different panel may have connected while the files were being checked.
    if (this.project?.id !== projectId) throw new Error("The active Premiere Pro project changed.");
    const insert = timeline === true && !("outputPaths" in output);
    if (insert && !this.supportsTimeline) throw new Error(timelineUpdate);
    await this.queue({
      id: randomUUID(),
      projectId,
      filePaths,
      destination,
      timeline: insert || undefined,
    });
  }

  async importWorkflow(projectId: string, filePaths: string[], destination: PremiereDestination) {
    if (!Array.isArray(filePaths) || filePaths.length === 0) {
      throw new Error("No files to import.");
    }
    await Promise.all(filePaths.map(checkMediaFile));
    if (this.project?.id !== projectId) throw new Error("The active Premiere Pro project changed.");
    await this.queue({ id: randomUUID(), projectId, filePaths, destination });
  }

  async exportAudio(request: Omit<ExportRequest, "kind" | "id">, signal: AbortSignal) {
    if (
      !this.supportsWorkflows ||
      this.project?.id !== request.projectId ||
      this.sequence?.id !== request.sequenceId
    ) {
      throw new Error("Connect the updated Premiere panel and open the original sequence.");
    }
    if (request.scope === "selected") {
      if (!this.supportsSelectionFingerprint) throw new Error(PREMIERE_SELECTION_UPDATE);
      if (!request.selectionFingerprint) throw new Error("Select audio clips before exporting.");
    }
    signal.throwIfAborted();
    return this.queue({ ...request, id: randomUUID(), kind: "export" }, signal);
  }

  private queue(
    request: ImportRequest | ExportRequest,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const { id } = request;
    const exporting = "kind" in request;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        // Once delivered, Premiere owns the export. Wait for acknowledgement
        // before letting the workflow remove its scratch directory.
        if (!exporting || !this.pending.get(id)?.delivered) finish("Workflow cancelled.");
      };
      const finish = (error?: string, warning?: string, confirmed = false) => {
        clearTimeout(timeout);
        signal?.removeEventListener("abort", cancel);
        const delivered = this.pending.get(id)?.delivered;
        this.pending.delete(id);
        if (exporting && delivered && !confirmed) {
          reject(new PremiereExportUnconfirmedError(error || "Premiere export not confirmed."));
        } else if (signal?.aborted)
          reject(new PremiereExportCancelledError(warning ?? (confirmed ? error : undefined)));
        else if (error) reject(new Error(error));
        else resolve(warning);
      };
      const timeout = setTimeout(
        () => {
          finish(
            exporting
              ? "Premiere Pro did not finish exporting audio."
              : "No confirmation from Premiere Pro. Check your project before sending again.",
          );
        },
        exporting ? 30 * 60 * 1000 : IMPORT_TIMEOUT,
      );
      this.pending.set(id, { request, delivered: false, finish });
      signal?.addEventListener("abort", cancel, { once: true });
    });
  }

  finishHandoff(result: HandoffResult) {
    if (this.handoff?.id === result.id) this.handoff.finish(result);
  }

  private async receive(body: Record<string, unknown>) {
    const { filePaths } = body;
    const project = readProject(body.project);
    const tool = HANDOFF_TOOLS.find((name) => name === body.tool);
    if (!tool) throw new Error("Unknown PostKit tool.");
    if (!Array.isArray(filePaths) || !filePaths.length || filePaths.length > MAX_FILES) {
      throw new Error(`Select between 1 and ${MAX_FILES} files.`);
    }
    const paths = [...new Set<string>(filePaths)];
    await Promise.all(paths.map(checkMediaFile));
    if (!this.port) throw new Error("Premiere Pro integration is disabled.");
    if (this.handoff) throw new Error("PostKit is reading another selection. Try again shortly.");
    const id = randomUUID();
    const { promise, resolve } = Promise.withResolvers<HandoffResult>();
    this.handoff = { id, finish: resolve };
    const timeout = setTimeout(
      () => resolve({ id, count: 0, error: "Check the queue in PostKit." }),
      60000,
    );
    try {
      this.options.onHandoff({ id, tool, project, filePaths: paths });
      const { count, error } = await promise;
      if (error || count === 0) throw new Error(error || "No new media was added.");
      return { ok: true, count };
    } finally {
      clearTimeout(timeout);
      this.handoff = undefined;
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const reply = (status: number, data: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };
    const { host, origin } = req.headers;
    // UXP uses localhost. Older panels use the numeric loopback address.
    if (
      (host !== `localhost:${this.port}` && host !== `${IPV4_LOOPBACK}:${this.port}`) ||
      (origin && origin !== "null" && !origin.startsWith("uxp://"))
    ) {
      return reply(403, { error: "Invalid origin." });
    }
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
      res.setHeader("Access-Control-Allow-Methods", "POST");
    }
    if (req.method === "OPTIONS") return reply(204, null);
    if (req.method !== "POST" || !req.headers["content-type"]?.startsWith("application/json")) {
      return reply(400, { error: "Expected a JSON POST request." });
    }
    const pairing = this.pairing;
    if (!pairing || !tokensEqual(req.headers.authorization, `Bearer ${pairing.key}`)) {
      return reply(401, { error: "Copy the pairing key from PostKit Settings and reconnect." });
    }
    try {
      const body = await readBody(req);
      if (!this.port) return reply(503, { error: "Premiere Pro integration is disabled." });
      if (this.pairing?.key !== pairing.key) throw new Error("Pairing was revoked.");
      switch (req.url) {
        case "/v1/poll":
          return reply(200, {
            request: this.poll(
              body.project === null ? null : readProject(body.project),
              body.pluginVersion,
              body.supportsTimeline === true,
              body.supportsWorkflows === true,
              body.supportsWorkflows === true && body.sequence ? readProject(body.sequence) : null,
              body.supportsSelectionFingerprint === true,
              typeof body.selectionFingerprint === "string" ? body.selectionFingerprint : undefined,
            ),
            handoffTools: body.pluginVersion ? HANDOFF_TOOLS : undefined,
            workflows:
              body.supportsWorkflows === true ? this.options.workflows?.panel() : undefined,
          });
        case "/v1/workflow": {
          if (
            !this.options.workflows ||
            !this.supportsWorkflows ||
            !this.project ||
            !this.sequence ||
            body.projectId !== this.project.id ||
            body.sequenceId !== this.sequence.id ||
            typeof body.id !== "string"
          ) {
            throw new Error("Check the active project and sequence before running the workflow.");
          }
          this.options.workflows.start(
            body.id,
            this.project.id,
            this.sequence.id,
            typeof body.selectionFingerprint === "string" ? body.selectionFingerprint : undefined,
          );
          return reply(200, { ok: true });
        }
        case "/v1/send":
          return reply(200, await this.receive(body));
        case "/v1/result": {
          const entry = typeof body.id === "string" && this.pending.get(body.id);
          if (!entry || !entry.delivered)
            return reply(404, { error: "Request is no longer pending." });
          if (body.error !== undefined && typeof body.error !== "string")
            throw new Error("Invalid result.");
          if (
            body.warning !== undefined &&
            (typeof body.warning !== "string" || body.warning.length > 2048)
          ) {
            throw new Error("Invalid result warning.");
          }
          if ("kind" in entry.request) this.armExpiry();
          entry.finish(body.error, body.warning, true);
          return reply(200, { ok: true });
        }
        default:
          return reply(404, { error: "Unknown request." });
      }
    } catch (err) {
      return reply(400, { error: err instanceof Error ? err.message : "Invalid request." });
    }
  }
}
