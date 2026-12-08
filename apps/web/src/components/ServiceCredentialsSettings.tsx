import { Trans, useLingui } from "@lingui/react/macro";
import type {
  ApifyActorSummary,
  CodeMode,
  DecisionEngineConfig,
  DecisionEngineMode,
  ServiceCredentialKey,
  ServiceCredentialsStatus,
  ServiceCredentialsUpdate,
} from "@rakazo/contracts";
import {
  DEFAULT_CODE_MODE,
  DEFAULT_DECISION_ENGINE_CONFIG,
  DEFAULT_DREX_BASE_URL,
  DEFAULT_JEV_BASE_URL,
  parseTelegramOwnerUserIds,
} from "@rakazo/contracts";
import { Button, Field, FieldLabel, Input, SectionHeading } from "@rakazo/ui-web";
import { useQuery } from "@tanstack/react-query";
import { Fragment, useEffect, useId, useState } from "react";
import { useSpaceQueries } from "../lib/query";
import { rpc } from "../lib/rpc";
import { errorText } from "../lib/user-error";
import { SuccessPop } from "./ai/primitives";

type Draft = Partial<Record<ServiceCredentialKey, string>>;
type FetchedModel = { id: string; label?: string };

const DECISION_MODES: Array<{ id: DecisionEngineMode; label: string }> = [
  { id: "off", label: "Off" },
  { id: "jev", label: "JEV" },
  { id: "drex", label: "DREX" },
  { id: "jev_drex", label: "JEV + DREX" },
];

/**
 * Deployment service keys an admin saves instead of setting environment
 * variables. Only which keys are set ever comes back from the server; the
 * Telegram owner IDs and JEV/DREX decision-engine configuration are not secret,
 * so they come back in full.
 */
export function ServiceCredentialsSettings() {
  const { t } = useLingui();
  const me = useQuery(useSpaceQueries().me.queryOptions());
  const baseId = useId();
  const [status, setStatus] = useState<ServiceCredentialsStatus | null>(null);
  const [draft, setDraft] = useState<Draft>({});
  // Null while untouched: the field then shows the saved IDs, which are not secret.
  const [ownerIdsDraft, setOwnerIdsDraft] = useState<string | null>(null);
  const [engineDraft, setEngineDraft] = useState<DecisionEngineConfig | null>(null);
  const [monidEnabledDraft, setMonidEnabledDraft] = useState<boolean | null>(null);
  const [toolLimitDraft, setToolLimitDraft] = useState<number | null>(null);
  const [toolLimitInput, setToolLimitInput] = useState<string | null>(null);
  const [codeModeDraft, setCodeModeDraft] = useState<CodeMode | null>(null);
  const [autoStopBrowserDraft, setAutoStopBrowserDraft] = useState<boolean | null>(null);
  const [apifyActorsDraft, setApifyActorsDraft] = useState<ApifyActorSummary[] | null>(null);
  const [apifySourceInput, setApifySourceInput] = useState("");
  const [apifyFetchNote, setApifyFetchNote] = useState<string | null>(null);
  const [fetchingApifyActors, setFetchingApifyActors] = useState(false);
  const [fetchedJevModels, setFetchedJevModels] = useState<FetchedModel[]>([]);
  const [fetchedDrexModels, setFetchedDrexModels] = useState<FetchedModel[]>([]);
  const [jevFetchNote, setJevFetchNote] = useState<string | null>(null);
  const [drexFetchNote, setDrexFetchNote] = useState<string | null>(null);
  const [fetchingProvider, setFetchingProvider] = useState<"jev" | "drex" | null>(null);
  const [pending, setPending] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const isAdmin = Boolean(me.data?.isAdmin);

  useEffect(() => {
    if (!isAdmin) return;
    let alive = true;
    rpc.serviceCredentials
      .get()
      .then((next) => {
        if (alive) setStatus(next);
      })
      .catch((caught: unknown) => {
        if (alive) setError(errorText(caught, t`Could not load service keys`));
      });
    return () => {
      alive = false;
    };
  }, [isAdmin, t]);

  if (!isAdmin) return null;
  if (!status) {
    return error ? (
      <p role="alert" className="text-body-sm text-destructive">
        {error}
      </p>
    ) : null;
  }

  const savedEngine: DecisionEngineConfig = {
    ...DEFAULT_DECISION_ENGINE_CONFIG,
    ...status.decisionEngine,
  };
  const engine: DecisionEngineConfig = engineDraft ?? savedEngine;
  const savedMonidEnabled = status.monidEnabled ?? true;
  const monidEnabled = monidEnabledDraft ?? savedMonidEnabled;
  const monidEnabledChanged = monidEnabled !== savedMonidEnabled;
  const savedToolLimit = status.maxToolCallsPerTurn ?? 250;
  const toolLimit = toolLimitDraft ?? savedToolLimit;
  const isUnlimitedToolLimit = toolLimit === 0;
  const toolLimitChanged = toolLimit !== savedToolLimit;
  const savedCodeMode: CodeMode = status.codeMode ?? DEFAULT_CODE_MODE;
  const codeMode: CodeMode = codeModeDraft ?? savedCodeMode;
  const codeModeChanged = codeMode !== savedCodeMode;
  const savedAutoStopBrowser = status.autoStopBrowserEnabled ?? true;
  const autoStopBrowser = autoStopBrowserDraft ?? savedAutoStopBrowser;
  const autoStopBrowserChanged = autoStopBrowser !== savedAutoStopBrowser;
  const savedApifyActors: ApifyActorSummary[] = status.apifyActors ?? [];
  const apifyActors: ApifyActorSummary[] = apifyActorsDraft ?? savedApifyActors;
  const apifyActorsChanged = JSON.stringify(apifyActors) !== JSON.stringify(savedApifyActors);
  const showJev = engine.mode === "jev" || engine.mode === "jev_drex";
  const showDrex = engine.mode === "drex" || engine.mode === "jev_drex";

  const fields: Array<{ key: ServiceCredentialKey; label: string }> = [
    { key: "tinyfishApiKey", label: t`Monid API key (TinyFish)` },
    { key: "naceApiKey", label: t`Nace API key (DREX)` },
    { key: "typesafeApiKey", label: t`JEV API key (TypeSafe / custom)` },
    { key: "apifyApiKey", label: t`Apify API token` },
    { key: "telegramBotToken", label: t`Telegram bot token` },
    { key: "telegramWebhookSecret", label: t`Telegram webhook secret` },
    { key: "whatsappAccessToken", label: t`WhatsApp access token` },
    { key: "whatsappPhoneNumberId", label: t`WhatsApp phone number ID` },
    { key: "whatsappAppSecret", label: t`WhatsApp app secret` },
    { key: "whatsappVerifyToken", label: t`WhatsApp verify token` },
  ];
  const ownerIdsText = ownerIdsDraft ?? status.telegramOwnerUserIds.join(", ");
  const ownerIdsChanged =
    JSON.stringify(parseTelegramOwnerUserIds(ownerIdsText)) !==
    JSON.stringify(status.telegramOwnerUserIds);
  const engineChanged = JSON.stringify(engine) !== JSON.stringify(savedEngine);
  const dirty =
    fields.some((field) => draft[field.key]?.trim()) ||
    ownerIdsChanged ||
    engineChanged ||
    monidEnabledChanged ||
    toolLimitChanged ||
    codeModeChanged ||
    autoStopBrowserChanged ||
    apifyActorsChanged;

  function patchEngine(patch: Partial<DecisionEngineConfig>) {
    setSaved(false);
    setEngineDraft({ ...engine, ...patch });
  }

  async function fetchModels(provider: "jev" | "drex") {
    if (fetchingProvider) return;
    setFetchingProvider(provider);
    setError(null);
    try {
      const result = await rpc.serviceCredentials.fetchDecisionModels({
        provider,
        baseUrl: provider === "jev" ? engine.jevBaseUrl : engine.drexBaseUrl,
        apiKey: provider === "jev" ? draft.typesafeApiKey : draft.naceApiKey,
      });
      if (provider === "jev") {
        setFetchedJevModels(result.models);
        setJevFetchNote(result.note ?? `Loaded ${result.models.length} models (${result.source}).`);
      } else {
        setFetchedDrexModels(result.models);
        setDrexFetchNote(
          result.note ?? `Loaded ${result.models.length} models (${result.source}).`,
        );
      }
    } catch (caught: unknown) {
      setError(errorText(caught, t`Could not load models`));
    } finally {
      setFetchingProvider(null);
    }
  }

  async function loadApifyActors(source?: string) {
    if (fetchingApifyActors) return;
    setFetchingApifyActors(true);
    setError(null);
    setApifyFetchNote(null);
    try {
      const trimmedSource = source?.trim() || undefined;
      const result = await rpc.serviceCredentials.fetchApifyActors({
        apiKey: draft.apifyApiKey?.trim() || undefined,
        ...(trimmedSource ? { source: trimmedSource } : {}),
      });
      if (!trimmedSource) {
        // Refreshing own actors: keep any third-party actors already added via URL, replace own list cleanly.
        const merged = new Map<string, ApifyActorSummary>();
        for (const incoming of result.actors) merged.set(incoming.id, incoming);
        setApifyActorsDraft([...merged.values()]);
      } else {
        // Adding from URL/username: merge with existing saved actors (deduped by id).
        const merged = new Map<string, ApifyActorSummary>();
        for (const existing of apifyActors) merged.set(existing.id, existing);
        for (const incoming of result.actors) merged.set(incoming.id, incoming);
        setApifyActorsDraft([...merged.values()]);
        setApifySourceInput("");
      }
      setApifyFetchNote(result.note ?? `Loaded ${result.actors.length} actors.`);
      setSaved(false);
    } catch (caught: unknown) {
      setError(errorText(caught, t`Could not load Apify actors`));
    } finally {
      setFetchingApifyActors(false);
    }
  }

  async function save() {
    if (pending || !dirty) return;
    const entries = ownerIdsText
      .split(",")
      .map((entry) => entry.trim())
      .filter(Boolean);
    if (entries.some((entry) => !/^\d+$/.test(entry))) {
      setError(t`Telegram user IDs must be numbers separated by commas.`);
      return;
    }
    const values: ServiceCredentialsUpdate = {
      telegramOwnerUserIds: ownerIdsText,
      ...(monidEnabledChanged ? { monidEnabled } : {}),
      ...(toolLimitChanged ? { maxToolCallsPerTurn: toolLimit } : {}),
      ...(codeModeChanged ? { codeMode } : {}),
      ...(autoStopBrowserChanged ? { autoStopBrowserEnabled: autoStopBrowser } : {}),
      ...(apifyActorsChanged ? { apifyActors } : {}),
      ...(engineChanged ? { decisionEngine: engine } : {}),
    };
    for (const field of fields) {
      const value = draft[field.key]?.trim();
      if (value) values[field.key] = value;
    }
    setPending(true);
    setError(null);
    try {
      setStatus(await rpc.serviceCredentials.update(values));
      setDraft({});
      setOwnerIdsDraft(null);
      setEngineDraft(null);
      setMonidEnabledDraft(null);
      setToolLimitDraft(null);
      setToolLimitInput(null);
      setCodeModeDraft(null);
      setAutoStopBrowserDraft(null);
      setApifyActorsDraft(null);
      setSaved(true);
    } catch (caught) {
      setError(errorText(caught, t`Could not save service keys`));
    } finally {
      setPending(false);
    }
  }

  async function remove(key: ServiceCredentialKey) {
    if (pending) return;
    setPending(true);
    setError(null);
    try {
      setStatus(await rpc.serviceCredentials.clear({ keys: [key] }));
      setSaved(false);
    } catch (caught) {
      setError(errorText(caught, t`Could not remove the saved key`));
    } finally {
      setPending(false);
    }
  }

  return (
    <div
      data-testid="service-credentials-settings"
      className="rounded-xl border border-border px-4 py-4"
    >
      <SectionHeading variant="heading">
        <Trans>Service keys</Trans>
      </SectionHeading>
      <form
        className="mt-4 grid gap-3"
        onSubmit={(event) => {
          event.preventDefault();
          void save();
        }}
      >
        {/* Edits made while a save is in flight would be replaced by what it saved. */}
        <fieldset className="contents" disabled={pending}>
          {/* Per-turn tool-call limit (1 to Unlimited) */}
          <div className="rounded-lg border border-border/80 bg-muted/30 p-3 grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-body font-medium">Per-turn tool-call limit</p>
                <p className="text-body-sm text-muted-foreground">
                  {isUnlimitedToolLimit
                    ? "Unlimited — bots can make as many tool calls per turn as needed."
                    : `Up to ${toolLimit} tool calls per turn (set any number from 1 up, or switch to Unlimited).`}
                </p>
              </div>
              <div
                className="flex gap-2"
                role="radiogroup"
                aria-label="Per-turn tool-call limit mode"
              >
                <Button
                  type="button"
                  size="sm"
                  variant={!isUnlimitedToolLimit ? "default" : "outline"}
                  onClick={() => {
                    const next = savedToolLimit > 0 ? savedToolLimit : 250;
                    setToolLimitDraft(next);
                    setToolLimitInput(String(next));
                    setSaved(false);
                  }}
                >
                  Custom
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant={isUnlimitedToolLimit ? "default" : "outline"}
                  onClick={() => {
                    setToolLimitDraft(0);
                    setToolLimitInput(null);
                    setSaved(false);
                  }}
                >
                  Unlimited
                </Button>
              </div>
            </div>
            {!isUnlimitedToolLimit ? (
              <div className="flex items-center gap-2 pt-1">
                <Input
                  id={`${baseId}-maxToolCallsPerTurn`}
                  type="number"
                  min={1}
                  max={100000}
                  step={1}
                  className="max-w-[160px]"
                  aria-label="Max tool calls per turn"
                  value={toolLimitInput ?? String(toolLimit)}
                  onChange={(event) => {
                    const raw = event.target.value;
                    setToolLimitInput(raw);
                    const parsed = Number.parseInt(raw, 10);
                    if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 100000) {
                      setToolLimitDraft(parsed);
                      setSaved(false);
                    }
                  }}
                />
                <span className="text-body-sm text-muted-foreground">
                  tool calls per turn (default 250)
                </span>
              </div>
            ) : null}
          </div>

          {/* Code Mode (TypeScript tool batching, inspired by Cloudflare Agents) */}
          <div className="rounded-lg border border-border/80 bg-muted/30 p-3 grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-body font-medium">Code Mode (TypeScript tool batching)</p>
                <p className="text-body-sm text-muted-foreground">
                  {codeMode === "off"
                    ? "Disabled — agents invoke tools one by one."
                    : codeMode === "compact"
                      ? "Compact MCP — collapses connected MCP tools into a single typed code_mode tool to cut schema token usage."
                      : "Hybrid — exposes the sandboxed code_mode tool alongside normal tools so agents can chain multi-step tool calls in one turn."}
                </p>
              </div>
              <div className="flex gap-2" role="radiogroup" aria-label="Code Mode">
                {(
                  [
                    { id: "off", label: "Off" },
                    { id: "hybrid", label: "Hybrid" },
                    { id: "compact", label: "Compact MCP" },
                  ] as const
                ).map((option) => (
                  <Button
                    key={option.id}
                    type="button"
                    size="sm"
                    variant={codeMode === option.id ? "default" : "outline"}
                    onClick={() => {
                      setCodeModeDraft(option.id);
                      setSaved(false);
                    }}
                  >
                    {option.label}
                  </Button>
                ))}
              </div>
            </div>
          </div>

          {/* Auto-stop browser when task finishes or model stops */}
          <div className="rounded-lg border border-border/80 bg-muted/30 p-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-body font-medium">Auto-stop browser when task finishes</p>
              <p className="text-body-sm text-muted-foreground">
                {autoStopBrowser
                  ? "Enabled — automatically closes browser tabs and stops Chromium as soon as a task finishes or the model stops (skips only during human browser takeover)."
                  : "Disabled — leaves browser tabs/processes warm between runs."}
              </p>
            </div>
            <div className="flex gap-2" role="radiogroup" aria-label="Auto-stop browser">
              <Button
                type="button"
                size="sm"
                variant={autoStopBrowser ? "default" : "outline"}
                onClick={() => {
                  setAutoStopBrowserDraft(true);
                  setSaved(false);
                }}
              >
                On
              </Button>
              <Button
                type="button"
                size="sm"
                variant={!autoStopBrowser ? "default" : "outline"}
                onClick={() => {
                  setAutoStopBrowserDraft(false);
                  setSaved(false);
                }}
              >
                Off
              </Button>
            </div>
          </div>

          {/* Apify Actors integration */}
          <div className="rounded-lg border border-border/80 bg-muted/30 p-3 grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-body font-medium">
                  Apify Actors (Web, Reddit, X &amp; Scraping)
                </p>
                <p className="text-body-sm text-muted-foreground">
                  {status.apifyApiKey || draft.apifyApiKey?.trim()
                    ? apifyActors.length > 0
                      ? `${apifyActors.length} personal actor${apifyActors.length === 1 ? "" : "s"} loaded — agents can run your actors or any Apify Store actor.`
                      : "Apify token ready — click Load my actors to pull your created actors."
                    : "Add your Apify API token below, then load your personal actors for agents to use."}
                </p>
              </div>
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={
                  fetchingApifyActors || (!status.apifyApiKey && !draft.apifyApiKey?.trim())
                }
                onClick={() => void loadApifyActors()}
              >
                {fetchingApifyActors ? "Loading…" : "Load my actors"}
              </Button>
              {apifyActors.length > 0 ? (
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  onClick={() => {
                    setApifyActorsDraft([]);
                    setApifyFetchNote("Cleared loaded actors (click Save to persist).");
                    setSaved(false);
                  }}
                >
                  Clear list
                </Button>
              ) : null}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Input
                type="text"
                value={apifySourceInput}
                onChange={(event) => setApifySourceInput(event.target.value)}
                placeholder="Paste any Apify user or actor URL (e.g. https://apify.com/apify or https://apify.com/apify/rag-web-browser)"
                className="flex-1 min-w-[220px]"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={
                  fetchingApifyActors ||
                  !apifySourceInput.trim() ||
                  (!status.apifyApiKey && !draft.apifyApiKey?.trim())
                }
                onClick={() => void loadApifyActors(apifySourceInput)}
              >
                {fetchingApifyActors ? "Loading…" : "Load from URL"}
              </Button>
            </div>
            {apifyFetchNote ? (
              <p className="text-body-sm text-muted-foreground">{apifyFetchNote}</p>
            ) : null}
            {apifyActors.length > 0 ? (
              <div className="max-h-44 overflow-y-auto rounded border border-border/60 bg-background/60 p-2 grid gap-1">
                {apifyActors.map((actor) => (
                  <div
                    key={actor.id}
                    className="text-body-sm flex items-center justify-between gap-2"
                  >
                    <span className="font-medium truncate">{actor.title || actor.fullName}</span>
                    <div className="flex items-center gap-2 shrink-0">
                      <span className="text-body-sm text-muted-foreground font-mono">
                        {actor.fullName}
                      </span>
                      <Button
                        type="button"
                        size="sm"
                        variant="ghost"
                        onClick={() => {
                          setApifyActorsDraft(apifyActors.filter((a) => a.id !== actor.id));
                          setSaved(false);
                        }}
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          {/* Monid Web Search & Fetch On/Off toggle */}
          <div className="rounded-lg border border-border/80 bg-muted/30 p-3 flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-body font-medium">
                Monid (Web Search, Free Social API &amp; Tools)
              </p>
              <p className="text-body-sm text-muted-foreground">
                {monidEnabled
                  ? status.tinyfishApiKey
                    ? "Enabled — using Monid free Web Search/Fetch, free Social API (Reddit, TikTok, YouTube, Instagram, LinkedIn), and 4,400+ Monid tools."
                    : "Enabled — save a Monid API key below to route search and fetch through Monid."
                  : "Off — Monid is paused (your saved key is kept); using DuckDuckGo + direct HTTP + browser fallback."}
              </p>
            </div>
            <div className="flex gap-2" role="radiogroup" aria-label="Monid web search and fetch">
              <Button
                type="button"
                size="sm"
                variant={monidEnabled ? "default" : "outline"}
                onClick={() => {
                  setMonidEnabledDraft(true);
                  setSaved(false);
                }}
              >
                On
              </Button>
              <Button
                type="button"
                size="sm"
                variant={!monidEnabled ? "default" : "outline"}
                onClick={() => {
                  setMonidEnabledDraft(false);
                  setSaved(false);
                }}
              >
                Off
              </Button>
            </div>
          </div>

          {/* Optional JEV / DREX Decision Engine selector (default Off) */}
          <div className="rounded-lg border border-border/80 bg-muted/30 p-3 grid gap-3">
            <div>
              <p className="text-body font-medium">JEV / DREX Decision Engine (optional)</p>
              <p className="text-body-sm text-muted-foreground">
                Default is Off. Enable JEV, DREX, or JEV + DREX for fast browser action control,
                cache-safe context pruning, and typed decisions.
              </p>
            </div>
            <div
              className="flex flex-wrap gap-2"
              role="radiogroup"
              aria-label="Decision engine mode"
            >
              {DECISION_MODES.map((opt) => (
                <Button
                  key={opt.id}
                  type="button"
                  size="sm"
                  variant={engine.mode === opt.id ? "default" : "outline"}
                  onClick={() => patchEngine({ mode: opt.id })}
                >
                  {opt.label}
                </Button>
              ))}
            </div>

            {showJev ? (
              <div className="grid gap-2 border-t border-border/60 pt-3">
                <p className="text-body-sm font-medium">JEV endpoint & model</p>
                <Field>
                  <FieldLabel htmlFor={`${baseId}-jevBaseUrl`}>JEV Base URL</FieldLabel>
                  <Input
                    id={`${baseId}-jevBaseUrl`}
                    type="url"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={DEFAULT_JEV_BASE_URL}
                    value={engine.jevBaseUrl}
                    onChange={(event) => patchEngine({ jevBaseUrl: event.target.value })}
                  />
                  <p className="text-body-sm text-muted-foreground">
                    Default: {DEFAULT_JEV_BASE_URL} (or custom gateway e.g.
                    https://100milionseek.top)
                  </p>
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${baseId}-jevModel`}>JEV Model</FieldLabel>
                  <div className="flex items-center gap-2">
                    <Input
                      id={`${baseId}-jevModel`}
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="jev-latest or jev-1.13-free"
                      value={engine.jevModel}
                      onChange={(event) => patchEngine({ jevModel: event.target.value })}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={fetchingProvider !== null}
                      onClick={() => void fetchModels("jev")}
                    >
                      {fetchingProvider === "jev" ? "Fetching..." : "Fetch models"}
                    </Button>
                  </div>
                  {fetchedJevModels.length > 0 ? (
                    <select
                      aria-label="Select fetched JEV model"
                      className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-body-sm"
                      value={engine.jevModel}
                      onChange={(event) => patchEngine({ jevModel: event.target.value })}
                    >
                      {fetchedJevModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label ?? m.id}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  {jevFetchNote ? (
                    <p className="text-body-sm text-muted-foreground">{jevFetchNote}</p>
                  ) : null}
                </Field>
              </div>
            ) : null}

            {showDrex ? (
              <div className="grid gap-2 border-t border-border/60 pt-3">
                <p className="text-body-sm font-medium">DREX (Nace) endpoint & model</p>
                <Field>
                  <FieldLabel htmlFor={`${baseId}-drexBaseUrl`}>DREX Base URL</FieldLabel>
                  <Input
                    id={`${baseId}-drexBaseUrl`}
                    type="url"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder={DEFAULT_DREX_BASE_URL}
                    value={engine.drexBaseUrl}
                    onChange={(event) => patchEngine({ drexBaseUrl: event.target.value })}
                  />
                  <p className="text-body-sm text-muted-foreground">
                    Default: {DEFAULT_DREX_BASE_URL}
                  </p>
                </Field>
                <Field>
                  <FieldLabel htmlFor={`${baseId}-drexModel`}>DREX Model</FieldLabel>
                  <div className="flex items-center gap-2">
                    <Input
                      id={`${baseId}-drexModel`}
                      type="text"
                      autoComplete="off"
                      spellCheck={false}
                      placeholder="drex-latest or drex-max-v1.2"
                      value={engine.drexModel}
                      onChange={(event) => patchEngine({ drexModel: event.target.value })}
                    />
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={fetchingProvider !== null}
                      onClick={() => void fetchModels("drex")}
                    >
                      {fetchingProvider === "drex" ? "Fetching..." : "Fetch models"}
                    </Button>
                  </div>
                  {fetchedDrexModels.length > 0 ? (
                    <select
                      aria-label="Select fetched DREX model"
                      className="mt-1 w-full rounded-md border border-border bg-background px-2 py-1.5 text-body-sm"
                      value={engine.drexModel}
                      onChange={(event) => patchEngine({ drexModel: event.target.value })}
                    >
                      {fetchedDrexModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.label ?? m.id}
                        </option>
                      ))}
                    </select>
                  ) : null}
                  {drexFetchNote ? (
                    <p className="text-body-sm text-muted-foreground">{drexFetchNote}</p>
                  ) : null}
                </Field>
              </div>
            ) : null}
          </div>

          {fields.map((field) => (
            <Fragment key={field.key}>
              <Field>
                <FieldLabel htmlFor={`${baseId}-${field.key}`}>{field.label}</FieldLabel>
                <div className="flex items-center gap-2">
                  <Input
                    id={`${baseId}-${field.key}`}
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={draft[field.key] ?? ""}
                    placeholder={status[field.key] ? t`Saved` : undefined}
                    onChange={(event) => {
                      setSaved(false);
                      setDraft({ ...draft, [field.key]: event.target.value });
                    }}
                  />
                  {status[field.key] ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      onClick={() => void remove(field.key)}
                    >
                      <Trans>Remove</Trans>
                    </Button>
                  ) : null}
                </div>
              </Field>
              {field.key === "telegramWebhookSecret" ? (
                <Field>
                  <FieldLabel htmlFor={`${baseId}-telegramOwnerUserIds`}>
                    <Trans>Owner Telegram user IDs</Trans>
                  </FieldLabel>
                  <Input
                    id={`${baseId}-telegramOwnerUserIds`}
                    type="text"
                    inputMode="numeric"
                    autoComplete="off"
                    spellCheck={false}
                    placeholder="123456789"
                    value={ownerIdsText}
                    onChange={(event) => {
                      setSaved(false);
                      setOwnerIdsDraft(event.target.value);
                    }}
                  />
                  <p className="text-body-sm text-muted-foreground">
                    <Trans>
                      Only these users can reach the bot; everyone else is ignored. Leave empty to
                      allow any linked account. Find your ID via @userinfobot on Telegram.
                    </Trans>
                  </p>
                </Field>
              ) : null}
            </Fragment>
          ))}
        </fieldset>
        <p className="text-body-sm text-muted-foreground">
          <Trans>Changes apply after a restart.</Trans>
        </p>
        {error ? (
          <p role="alert" className="text-body-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div className="flex items-center gap-3">
          <Button type="submit" size="sm" disabled={pending || !dirty}>
            <Trans>Save</Trans>
          </Button>
          {saved ? <SuccessPop label={t`Saved`} /> : null}
        </div>
      </form>
    </div>
  );
}
