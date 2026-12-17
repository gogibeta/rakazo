import { Trans, useLingui } from "@lingui/react/macro";
import { Badge, Button, Spinner, toast } from "@rakazo/ui-web";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CheckCircle2, RefreshCw, Terminal } from "lucide-react";
import { useEffect, useState } from "react";
import { useSpaceQueries } from "../lib/query";
import { rpc } from "../lib/rpc";
import { errorText } from "../lib/user-error";

const POLL_INTERVAL_MS = 3_000;

function shortSha(sha: string | null | undefined): string {
  if (!sha) return "unknown";
  return sha.length > 12 ? sha.slice(0, 10) : sha;
}

export function ServerUpdateSection() {
  const { t } = useLingui();
  const queries = useSpaceQueries();
  const [waiting, setWaiting] = useState(false);
  const [baselineRevision, setBaselineRevision] = useState<string | null>(null);
  const [baselineFinishedAt, setBaselineFinishedAt] = useState<string | null>(null);

  const status = useQuery({
    ...queries.updater.status.queryOptions(),
    retry: false,
    refetchOnWindowFocus: "always",
    refetchInterval: waiting ? POLL_INTERVAL_MS : false,
  });

  const supported = status.data?.supported === true;
  const running = status.data?.running === true;
  const inProgress = waiting || running;

  const check = useMutation({
    mutationFn: () => rpc.updater.check({}),
    onError: (error) => {
      toast.error(errorText(error, t`Could not check for updates.`));
    },
  });

  const apply = useMutation({
    mutationFn: () => rpc.updater.apply({}),
    onMutate: () => {
      setBaselineRevision(status.data?.revision ?? null);
      setBaselineFinishedAt(status.data?.lastRun?.finishedAt ?? null);
      setWaiting(true);
    },
    onSuccess: (run) => {
      if (run.ok) {
        toast.success(t`Server update completed. Reloading when ready.`);
      } else {
        setWaiting(false);
        toast.error(run.error ?? t`Server update failed.`);
      }
      void status.refetch();
    },
    onError: () => {
      // Expected if the updater recreates the API container mid-request; polling detects completion.
      setWaiting(true);
    },
  });

  useEffect(() => {
    if (!waiting || !status.data) return;
    if (status.data.running) return;
    const finishedAt = status.data.lastRun?.finishedAt ?? null;
    const revisionChanged =
      baselineRevision !== null &&
      status.data.revision !== null &&
      status.data.revision !== baselineRevision;
    const runFinished = finishedAt !== null && finishedAt !== baselineFinishedAt;
    if (revisionChanged || runFinished) {
      setWaiting(false);
    }
  }, [waiting, status.data, baselineRevision, baselineFinishedAt]);

  const data = status.data;
  const checkData = check.data;
  const updateAvailable = checkData?.status === "available";
  const lastRun = data?.lastRun ?? null;

  return (
    <section className="space-y-4 rounded-xl border bg-card p-5">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <h2 className="font-medium text-body">
              <Trans>Server updates</Trans>
            </h2>
            {data ? (
              <Badge variant={supported ? "secondary" : "outline"}>
                {supported ? t`Sidecar connected` : t`CLI mode`}
              </Badge>
            ) : null}
          </div>
          <p className="text-muted-foreground text-label">
            <Trans>
              Check for new releases, apply updates with automatic orphan cleanup, or roll back
              safely.
            </Trans>
          </p>
        </div>

        <div className="flex items-center gap-2">
          {supported ? (
            <>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={inProgress || check.isPending}
                onClick={() => check.mutate()}
              >
                <RefreshCw className={`mr-1.5 size-3.5 ${check.isPending ? "animate-spin" : ""}`} />
                <Trans>Check for updates</Trans>
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={inProgress || !updateAvailable}
                onClick={() => apply.mutate()}
              >
                {inProgress ? <Spinner className="mr-1.5 size-3.5" /> : null}
                <Trans>Update now</Trans>
              </Button>
            </>
          ) : null}
        </div>
      </div>

      {status.isPending ? (
        <div className="flex items-center gap-2 text-muted-foreground text-label">
          <Spinner className="size-4" />
          <Trans>Checking updater status...</Trans>
        </div>
      ) : null}

      {status.isError && !inProgress ? (
        <div className="rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-destructive text-label">
          {errorText(status.error, t`Could not reach the updater service.`)}
        </div>
      ) : null}

      {data ? (
        <div className="grid gap-2 rounded-lg bg-muted/40 p-3 text-label sm:grid-cols-3">
          <div>
            <div className="text-muted-foreground text-caption">
              <Trans>Current revision</Trans>
            </div>
            <div className="font-mono text-caption">{shortSha(data.revision ?? data.commit)}</div>
          </div>
          <div>
            <div className="text-muted-foreground text-caption">
              <Trans>Image tag</Trans>
            </div>
            <div className="font-mono text-caption">{data.imageTag ?? "local"}</div>
          </div>
          <div>
            <div className="text-muted-foreground text-caption">
              <Trans>Branch</Trans>
            </div>
            <div className="font-mono text-caption">{data.branch ?? "main"}</div>
          </div>
        </div>
      ) : null}

      {inProgress ? (
        <div className="flex items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-label">
          <Spinner className="size-4" />
          <Trans>
            Update in progress. Containers are being updated and old orphans removed; this page will
            reconnect automatically.
          </Trans>
        </div>
      ) : null}

      {checkData && !inProgress ? (
        <div className="rounded-lg border px-3 py-2 text-label">
          {checkData.status === "up-to-date" ? (
            <div className="flex items-center gap-2 text-emerald-600 dark:text-emerald-400">
              <CheckCircle2 className="size-4" />
              <Trans>Server is up to date.</Trans>
            </div>
          ) : checkData.status === "available" ? (
            <div className="space-y-1">
              <div className="font-medium">
                <Trans>
                  Update available ({checkData.targetTag ?? shortSha(checkData.targetCommit)})
                </Trans>
              </div>
              {checkData.reason ? (
                <p className="text-muted-foreground text-caption">{checkData.reason}</p>
              ) : null}
            </div>
          ) : (
            <div className="text-amber-600 dark:text-amber-400">
              {checkData.reason ?? t`Update cannot run right now.`}
            </div>
          )}
        </div>
      ) : null}

      {lastRun && !inProgress ? (
        <div
          className={`rounded-lg border px-3 py-2 text-caption ${
            lastRun.ok
              ? "border-emerald-500/30 bg-emerald-500/5 text-emerald-700 dark:text-emerald-300"
              : "border-destructive/30 bg-destructive/5 text-destructive"
          }`}
        >
          <div className="font-medium">
            {lastRun.ok ? t`Last update succeeded` : t`Last update failed`}
            {lastRun.toTag ? ` (${lastRun.toTag})` : ""}
          </div>
          {lastRun.error ? <div className="mt-1">{lastRun.error}</div> : null}
          {lastRun.restartAdvice ? <div className="mt-1">{lastRun.restartAdvice}</div> : null}
        </div>
      ) : null}

      {data && !supported ? (
        <div className="space-y-2 rounded-lg border bg-muted/20 p-3 text-caption">
          <div className="flex items-center gap-1.5 font-medium text-foreground">
            <Terminal className="size-3.5" />
            <Trans>One-command host update (auto-cleans old containers &amp; images)</Trans>
          </div>
          {data.unsupportedReason ? (
            <p className="text-muted-foreground">{data.unsupportedReason}</p>
          ) : null}
          <pre className="overflow-x-auto rounded bg-background p-2 font-mono text-caption">
            {data.manualCommands.join("\n")}
          </pre>
        </div>
      ) : null}
    </section>
  );
}
