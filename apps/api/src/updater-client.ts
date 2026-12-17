import { ORPCError } from "@orpc/server";
import type {
  ServerUpdateCheck,
  ServerUpdateRequest,
  ServerUpdateRun,
  ServerUpdateStatus,
} from "@rakazo/contracts";
import { ServerUpdateRunSchema } from "@rakazo/contracts";
import {
  chooseUpdateStrategy,
  DEFAULT_UPDATE_BRANCH,
  isOfficialRepoUrl,
  OFFICIAL_REPO_URL,
  repoIdentity,
} from "@rakazo/core";

const DEFAULT_TIMEOUT_MS = 15_000;
const APPLY_TIMEOUT_MS = 30 * 60_000;

interface SidecarCheckout {
  available: boolean;
  commit: string | null;
  branch: string | null;
  remoteUrl: string | null;
  dirty: boolean;
  dirtyPaths: string[];
}

interface SidecarState {
  image?: string | null;
  imageRevision?: string | null;
  imageSource?: string | null;
  currentTag: string | null;
  previousTag: string | null;
  running: boolean;
  lastRun: ServerUpdateRun | null;
  checkout: SidecarCheckout;
}

interface SidecarPlan {
  strategy: "pull" | "build";
  reason: string;
  currentTag: string | null;
  previousTag: string | null;
  targetTag: string | null;
  targetCommit: string | null;
  upToDate: boolean;
  checkout: SidecarCheckout;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new ORPCError("BAD_GATEWAY", { message: "Unexpected response from updater sidecar." });
}

function asNullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseCheckout(raw: unknown): SidecarCheckout {
  const obj = asRecord(raw);
  return {
    available: obj.available === true,
    commit: asNullableString(obj.commit),
    branch: asNullableString(obj.branch),
    remoteUrl: asNullableString(obj.remoteUrl),
    dirty: obj.dirty === true,
    dirtyPaths: Array.isArray(obj.dirtyPaths)
      ? obj.dirtyPaths.filter((entry): entry is string => typeof entry === "string")
      : [],
  };
}

function parseState(raw: unknown): SidecarState {
  const obj = asRecord(raw);
  const lastRun =
    obj.lastRun === null || obj.lastRun === undefined
      ? null
      : ServerUpdateRunSchema.parse(obj.lastRun);
  return {
    image: asNullableString(obj.image),
    imageRevision: asNullableString(obj.imageRevision),
    imageSource: asNullableString(obj.imageSource),
    currentTag: asNullableString(obj.currentTag),
    previousTag: asNullableString(obj.previousTag),
    running: obj.running === true,
    lastRun,
    checkout: parseCheckout(obj.checkout),
  };
}

function parsePlan(raw: unknown): SidecarPlan {
  const obj = asRecord(raw);
  const strategy = obj.strategy === "build" ? "build" : "pull";
  return {
    strategy,
    reason: typeof obj.reason === "string" ? obj.reason : "",
    currentTag: asNullableString(obj.currentTag),
    previousTag: asNullableString(obj.previousTag),
    targetTag: asNullableString(obj.targetTag),
    targetCommit: asNullableString(obj.targetCommit),
    upToDate: obj.upToDate === true,
    checkout: parseCheckout(obj.checkout),
  };
}

export interface UpdaterClientConfig {
  updaterUrl?: string;
  updaterToken?: string;
  /** Repository to track when the sidecar reports no checkout remote (image deployments). */
  repoUrl?: string;
  revision?: string;
  version?: string;
  fetchImpl?: typeof fetch;
}

export interface UpdaterClient {
  status(): Promise<ServerUpdateStatus>;
  check(input?: ServerUpdateRequest): Promise<ServerUpdateCheck>;
  apply(input?: ServerUpdateRequest): Promise<ServerUpdateRun>;
}

const MANUAL_UPDATE_COMMANDS = [
  "./scripts/update.sh",
  "./scripts/update.sh --check",
  "./scripts/update.sh --rollback",
];

function unavailableStatus(
  revision: string | undefined,
  version: string,
  reason: string,
): ServerUpdateStatus {
  return {
    supported: false,
    unsupportedReason: reason,
    installKind: "compose",
    manualCommands: MANUAL_UPDATE_COMMANDS,
    mode: "unavailable",
    strategy: null,
    strategyNote: null,
    version,
    revision: revision ?? null,
    commit: revision ?? null,
    branch: DEFAULT_UPDATE_BRANCH,
    remoteUrl: null,
    dirty: false,
    dirtyPaths: [],
    image: null,
    imageTag: null,
    previousImageTag: null,
    canRollback: false,
    source: {
      repoUrl: OFFICIAL_REPO_URL,
      branch: DEFAULT_UPDATE_BRANCH,
      official: true,
    },
    officialRepoUrl: OFFICIAL_REPO_URL,
    restartSupervisor: "none",
    restartAdvice: "Run ./scripts/update.sh on the host to pull, rebuild, and clean up safely.",
    running: false,
    lastRun: null,
  };
}

export function createUpdaterClient(config: UpdaterClientConfig): UpdaterClient {
  const baseUrl = config.updaterUrl?.trim().replace(/\/+$/, "") || "";
  const token = config.updaterToken?.trim() || "";
  const version = config.version ?? "0.1.0";
  const fetchImpl = config.fetchImpl ?? fetch;

  function configured(): boolean {
    return baseUrl.length > 0 && token.length > 0;
  }

  async function requestSidecar(
    path: "/state" | "/plan" | "/apply",
    method: "GET" | "POST",
    body?: unknown,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<unknown> {
    if (!configured()) {
      throw new ORPCError("PRECONDITION_FAILED", {
        message:
          "Updater sidecar is not configured. Set RAKAZO_UPDATER_URL and RAKAZO_UPDATER_TOKEN, or run ./scripts/update.sh on the host.",
      });
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: controller.signal,
      });
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (!response.ok) {
        const errorText =
          parsed &&
          typeof parsed === "object" &&
          "error" in parsed &&
          typeof parsed.error === "string"
            ? parsed.error
            : `Updater sidecar returned HTTP ${response.status}.`;
        throw new ORPCError(response.status === 409 ? "CONFLICT" : "BAD_REQUEST", {
          message: errorText,
        });
      }
      return parsed;
    } catch (error) {
      if (error instanceof ORPCError) throw error;
      throw new ORPCError("BAD_GATEWAY", {
        message:
          "Could not reach the updater sidecar. It may be stopped, or the API is restarting after an update.",
      });
    } finally {
      clearTimeout(timer);
    }
  }

  // The sidecar requires an explicit repository and branch on /plan and /apply. Resolve them the
  // same way status() reports the source: caller input wins, then the checkout's own remote,
  // then the configured repository (forks), then the official repository.
  async function resolveRequest(input?: ServerUpdateRequest): Promise<ServerUpdateRequest> {
    if (input?.repoUrl && input?.branch) return input;
    const state = parseState(await requestSidecar("/state", "GET"));
    return {
      repoUrl: input?.repoUrl ?? state.checkout.remoteUrl ?? config.repoUrl ?? OFFICIAL_REPO_URL,
      branch: input?.branch ?? state.checkout.branch ?? DEFAULT_UPDATE_BRANCH,
    };
  }

  return {
    async status(): Promise<ServerUpdateStatus> {
      if (!configured()) {
        return unavailableStatus(
          config.revision,
          version,
          "In-app updater sidecar is not enabled. Enable the Compose updater profile (RAKAZO_UPDATER_URL + RAKAZO_UPDATER_TOKEN) or run ./scripts/update.sh on the host.",
        );
      }
      const state = parseState(await requestSidecar("/state", "GET"));
      const repoUrl = state.checkout.remoteUrl ?? config.repoUrl ?? OFFICIAL_REPO_URL;
      const branch = state.checkout.branch ?? DEFAULT_UPDATE_BRANCH;
      const official = isOfficialRepoUrl(repoUrl);
      const decision = chooseUpdateStrategy({
        official,
        imageSourceMatchesRepo:
          state.imageSource !== null &&
          state.imageSource !== undefined &&
          repoIdentity(state.imageSource) === repoIdentity(repoUrl),
      });
      return {
        supported: true,
        unsupportedReason: null,
        installKind: "sidecar",
        manualCommands: [],
        mode: "sidecar",
        strategy: decision.strategy,
        strategyNote: decision.reason,
        version,
        revision: config.revision ?? state.checkout.commit ?? state.imageRevision ?? null,
        commit: state.checkout.commit ?? state.imageRevision ?? null,
        branch,
        remoteUrl: state.checkout.remoteUrl,
        dirty: state.checkout.dirty,
        dirtyPaths: state.checkout.dirtyPaths,
        image: state.image ?? null,
        imageTag: state.currentTag,
        previousImageTag: state.previousTag,
        canRollback: Boolean(state.previousTag && state.previousTag !== state.currentTag),
        source: { repoUrl, branch, official },
        officialRepoUrl: OFFICIAL_REPO_URL,
        restartSupervisor: "none",
        restartAdvice:
          "The updater sidecar recreates updated containers and removes orphaned ones.",
        running: state.running,
        lastRun: state.lastRun,
      };
    },

    async check(input?: ServerUpdateRequest): Promise<ServerUpdateCheck> {
      if (!configured()) {
        return {
          status: "unavailable",
          reason:
            "In-app updater sidecar is not enabled. Run ./scripts/update.sh --check on the host.",
          changed: [],
          commit: config.revision ?? null,
          targetCommit: null,
          targetTag: null,
          behindBy: 0,
        };
      }
      const plan = parsePlan(await requestSidecar("/plan", "POST", await resolveRequest(input)));
      if (plan.strategy === "build" && plan.checkout.dirty) {
        return {
          status: "dirty",
          reason: "The server git checkout has uncommitted changes. Clean or stash them first.",
          changed: plan.checkout.dirtyPaths,
          commit: plan.checkout.commit,
          targetCommit: plan.targetCommit,
          targetTag: plan.targetTag,
          behindBy: 0,
        };
      }
      return {
        status: plan.upToDate ? "up-to-date" : "available",
        reason: plan.reason,
        changed: [],
        commit: plan.checkout.commit,
        targetCommit: plan.targetCommit,
        targetTag: plan.targetTag,
        behindBy: plan.upToDate ? 0 : 1,
      };
    },

    async apply(input?: ServerUpdateRequest): Promise<ServerUpdateRun> {
      const raw = await requestSidecar(
        "/apply",
        "POST",
        await resolveRequest(input),
        APPLY_TIMEOUT_MS,
      );
      return ServerUpdateRunSchema.parse(raw);
    },
  };
}
