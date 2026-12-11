import { FormEvent, useEffect, useRef, useState } from "react";
import { AlertCircle, Check, CheckCircle2, ChevronDown, Clock, ExternalLink, Github, Loader2, RefreshCw, RotateCcw, Terminal, WandSparkles } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { useToast } from "@/hooks/use-toast";
import GithubTokenConnect from "@/components/github-token-connect";
import AgentFace, { TypingDots } from "@/components/agent-face";

const BASE = import.meta.env.BASE_URL;

type CheckResult = { name: string; ok: boolean; detail: string; status?: number };
type AgentBuild = {
  id: number;
  prompt: string;
  name?: string | null;
  status: string;
  error?: string | null;
  plan?: { appName?: string; summary?: string; resources?: Array<{ name: string; endpoints: Array<{ method: string; path: string }> }>; endpoints?: Array<{ method: string; path: string }> } | null;
  parentId?: number | null;
  builtinDb?: boolean;
  envVarKeys?: string[];
  testResults?: { ok: boolean; results: CheckResult[] } | null;
  liveCheck?: { ok: boolean; url: string; title?: string; checks: CheckResult[]; browser: { available: boolean; ok?: boolean; detail: string; screenshot?: string; flow?: { attempted: boolean; ok: boolean; detail: string }; vision?: { ok: boolean | null; issues: string[]; detail: string } } } | null;
  repoUrl?: string | null;
  publicUrl?: string | null;
  previewUrl?: string | null;
  previewExpiresAt?: string | null;
  deploymentStatus?: string | null;
  webDeploymentId?: number | null;
  buildLog?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  elapsedMs?: number | null;
};

type BuildActivity = {
  id: number;
  seq: number;
  kind: string;
  label: string;
  detail?: string | null;
  command?: string | null;
  exitCode?: number | null;
  durationMs?: number | null;
  files?: string[];
  commands?: Array<{ command: string; exitCode: number | null; durationMs: number; timedOut?: boolean }>;
  ok?: boolean | null;
  createdAt?: string | null;
};

const STAGES = ["planning", "generating", "testing", "awaiting_preview", "publishing", "deploying", "verifying", "live"] as const;
const STAGE_LABELS: Record<string, string> = { planning: "Plan", generating: "Build", testing: "Test APIs", awaiting_preview: "Preview", publishing: "Publish", deploying: "Deploy", verifying: "Live check", live: "Live" };

// Statuses in which a build is still working (the elapsed clock ticks,
// the face broadcasts "working", and Cancel is offered). Everything else
// — live, failed, cancelled, awaiting_confirm — is settled or waiting.
const WORKING_STATUSES = ["planning", "generating", "testing", "publishing", "deploying", "verifying", "cancelling"];
function isWorking(status: string) {
  return WORKING_STATUSES.includes(status);
}

function statusTone(status: string) {
  if (status === "live") return "border-accent/30 bg-accent/10 text-accent";
  if (status === "failed") return "border-destructive/30 bg-destructive/10 text-destructive";
  if (status === "cancelled") return "border-border bg-muted/30 text-muted-foreground";
  return "border-primary/30 bg-primary/10 text-primary";
}

function stageLabel(status: string) {
  switch (status) {
    case "planning": return "Planning the app and its API…";
    case "generating": return "Writing the backend and frontend code…";
    case "testing": return "Booting the app in a sandbox and testing every API endpoint…";
    case "publishing": return "Publishing the tested code to your GitHub…";
    case "deploying": return "Deploying on BERAHOST…";
    case "verifying": return "Checking the live deployment…";
    case "live": return "Live";
    case "failed": return "Failed";
    case "awaiting_confirm": return "Plan ready — waiting for your confirmation before anything is built or published.";
    case "awaiting_preview": return "Preview ready — open it, try the app, then publish or cancel. Nothing is published yet.";
    case "cancelling": return "Cancelling — stopping at the next safe point…";
    case "cancelled": return "Cancelled";
    default: return status;
  }
}

function formatElapsed(ms: number) {
  const secs = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(secs / 3600);
  const m = Math.floor((secs % 3600) / 60);
  const s = secs % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}

// Ticking elapsed clock for an in-progress build (from createdAt); for a
// finished build it renders the total run time once, from createdAt to
// updatedAt.
function ElapsedTimer({ build, active }: { build: AgentBuild; active: boolean }) {
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!active) return;
    const t = window.setInterval(() => setTick((x) => x + 1), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  if (!build.createdAt) return null;
  const start = new Date(build.createdAt).getTime();
  if (Number.isNaN(start)) return null;
  // Finished builds use the server's own elapsed time (createdAt ->
  // updatedAt as the server measured it); a working build ticks live.
  if (!active && typeof build.elapsedMs === "number") {
    return (
      <span className="inline-flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
        <Clock className="h-3.5 w-3.5" />
        {`Worked for ${formatElapsed(build.elapsedMs)}`}
      </span>
    );
  }
  const end = active ? Date.now() : build.updatedAt ? new Date(build.updatedAt).getTime() : start;
  return (
    <span className="inline-flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
      <Clock className="h-3.5 w-3.5" />
      {active ? `Working · ${formatElapsed(end - start)} so far` : `Worked for ${formatElapsed(end - start)}`}
    </span>
  );
}

// A failed build's status is just "failed" — infer the stage it died in
// from the evidence on the row, so the stepper can mark it honestly.
function failedStageIdx(b: AgentBuild) {
  if (b.liveCheck) return STAGES.indexOf("verifying");
  if (b.repoUrl) return STAGES.indexOf("deploying");
  if (b.testResults && !b.testResults.ok) return STAGES.indexOf("testing");
  if (b.testResults) return STAGES.indexOf("publishing");
  if (b.plan) return STAGES.indexOf("generating");
  return STAGES.indexOf("planning");
}

function StageStepper({ build }: { build: AgentBuild }) {
  const failed = build.status === "failed";
  const live = build.status === "live";
  const currentIdx = failed ? failedStageIdx(build) : STAGES.indexOf(build.status as any);
  if (!failed && !live && currentIdx < 0) return null;
  return (
    <div>
      <ol className="flex items-start overflow-x-auto pb-1">
        {STAGES.map((s, i) => {
          const done = live ? i < STAGES.length - 1 : i < currentIdx;
          const isCurrent = !failed && !live && i === currentIdx;
          const isFailed = failed && i === currentIdx;
          const isLive = live && i === STAGES.length - 1;
          return (
            <li key={s} className="flex items-start">
              {i > 0 && <span className={`mx-1.5 mt-[13px] h-px w-5 shrink-0 sm:w-8 ${done || isLive ? "bg-accent/50" : "bg-border"}`} />}
              <span className="flex w-14 shrink-0 flex-col items-center gap-1 text-center">
                <span className={`relative flex h-7 w-7 items-center justify-center rounded-full border ${
                  isFailed ? "border-destructive/40 bg-destructive/10 text-destructive"
                  : done || isLive ? "border-accent/40 bg-accent/10 text-accent"
                  : isCurrent ? "border-primary/50 bg-primary/10 text-primary"
                  : "border-border bg-muted/30 text-muted-foreground"}`}>
                  {isFailed ? <AlertCircle className="h-4 w-4" />
                    : done || isLive ? <Check className="h-4 w-4" />
                    : isCurrent ? <Loader2 className="h-4 w-4 animate-spin" />
                    : <span className="text-[11px] font-medium">{i + 1}</span>}
                  {isCurrent && <span className="agent-bera-dot absolute inset-0 rounded-full bg-primary/40" />}
                </span>
                <span className={`text-[11px] leading-tight ${isFailed ? "font-medium text-destructive" : isCurrent ? "font-medium text-primary" : done || isLive ? "text-accent" : "text-muted-foreground"}`}>{STAGE_LABELS[s]}</span>
              </span>
            </li>
          );
        })}
      </ol>
      <p className="mt-1 text-xs text-muted-foreground">{stageLabel(build.status)}</p>
    </div>
  );
}

// The build's own log, streamed by the poll into a terminal-style console:
// dark, monospace, auto-scrolled to the newest line as lines arrive.
// Expanded while the build runs; collapsible once it has finished.
function BuildConsole({ build, active }: { build: AgentBuild; active: boolean }) {
  const preRef = useRef<HTMLPreElement>(null);
  const [open, setOpen] = useState(active);
  useEffect(() => { if (active) setOpen(true); }, [active]);
  useEffect(() => {
    const el = preRef.current;
    if (open && el) el.scrollTop = el.scrollHeight;
  }, [build.buildLog, open]);
  if (!build.buildLog) return null;
  const lines = build.buildLog.split("\n").filter((l) => l.trim().length > 0).length;
  return (
    <div className="overflow-hidden rounded-xl border border-border/60 bg-black/60">
      <button type="button" onClick={() => setOpen((o) => !o)} className="flex w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left">
        <span className="flex items-center gap-2 font-mono text-[11px] uppercase tracking-wider text-zinc-400">
          <Terminal className="h-3.5 w-3.5 text-primary" />
          Build console
          {active && <span className="flex items-center gap-1.5 normal-case text-primary"><span className="agent-bera-dot h-1.5 w-1.5 rounded-full bg-primary" /> live</span>}
        </span>
        <span className="flex items-center gap-2 font-mono text-[10px] text-zinc-500">
          {lines} lines
          <ChevronDown className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-180" : ""}`} />
        </span>
      </button>
      {open && (
        <pre ref={preRef} className="max-h-80 select-text overflow-auto whitespace-pre-wrap break-words border-t border-white/10 p-3 font-mono text-[11px] leading-relaxed text-zinc-200">
          {build.buildLog}
        </pre>
      )}
    </div>
  );
}

function CheckList({ results }: { results: CheckResult[] }) {
  return (
    <ul className="space-y-1">
      {results.map((r) => (
        <li key={r.name} className="flex items-start gap-1.5 text-xs">
          {r.ok
            ? <CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0 text-accent" />
            : <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0 text-destructive" />}
          <span className="min-w-0">
            <span className="font-medium">{r.name}</span>
            {r.detail ? <span className="text-muted-foreground"> — {r.detail}</span> : null}
          </span>
        </li>
      ))}
    </ul>
  );
}

function formatShortDate(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

// The build log is the only activity record the server keeps: timestamped
// prose lines, one per real step ("Generated 12 files: …", "Endpoint
// tests: 9/9 checks passed", "Published to github.com/…"). It records no
// shell commands, so this timeline never claims a command count — every
// row below is a line from the build's own log, with its timestamp, and
// the summary counts only what the log (or the API fields) actually say.
type LogLine = { time: string | null; text: string };
function parseBuildLog(log: string | null | undefined): LogLine[] {
  if (!log) return [];
  return log.split("\n").map((raw) => {
    const m = raw.match(/^\[([^\]]+)\]\s*(.*)$/);
    if (!m) return { time: null, text: raw.trim() };
    const t = new Date(m[1]);
    return { time: Number.isNaN(t.getTime()) ? m[1] : t.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }), text: m[2].trim() };
  }).filter((l) => l.text.length > 0);
}

function classifyLogLine(text: string): string {
  if (/^Plan:/.test(text)) return "Plan";
  if (/^Generated \d+ files:/.test(text)) return "Build";
  if (/^Endpoint tests/.test(text)) return "Verify";
  if (/^Repair round/.test(text)) return "Fix";
  if (/^Published to|^Updated github\.com/.test(text)) return "Publish";
  if (/^Live check/.test(text)) return "Verify";
  if (/^Explored the external API/.test(text)) return "Plan";
  if (/^Environment variables provided/.test(text)) return "Plan";
  if (/^Edit requested/.test(text)) return "Plan";
  if (/^Post-deploy repair/.test(text)) return "Verify";
  return "Log";
}

// Activity timeline: the build's REAL evidence rows from
// GET /agent-bera/builds/:id/activity — the exact shell command with
// its exit code and duration, the files a step touched, and whether
// its verification passed. Rows arrive as the agent works (the page's
// live stream refreshes the build, which re-fetches this list). When
// a build has no structured rows yet (an older build, or one whose
// activity recording failed), the timeline falls back to the build's
// own log lines — and says so, instead of inventing commands.
function ActivityTimeline({ build }: { build: AgentBuild }) {
  const [activities, setActivities] = useState<BuildActivity[] | null>(null);
  const lastFetchRef = useRef(0);
  useEffect(() => {
    let cancelled = false;
    const now = Date.now();
    if (now - lastFetchRef.current < 1000) return;
    lastFetchRef.current = now;
    apiFetch(`/api/agent-bera/builds/${build.id}/activity`)
      .then((r: any) => { if (!cancelled && Array.isArray(r?.activities)) setActivities(r.activities); })
      .catch(() => { /* keep the log-lines fallback */ });
    return () => { cancelled = true; };
  }, [build.id, build.updatedAt]);
  const lines = parseBuildLog(build.buildLog);
  if (activities && activities.length > 0) {
    const kindLabel = (kind: string) => {
      switch (kind) {
        case "plan": return "Plan";
        case "generate": return "Build";
        case "test": return "Verify";
        case "repair": return "Fix";
        case "publish": return "Publish";
        case "deploy": return "Deploy";
        case "verify": return "Verify";
        case "error": return "Error";
        default: return "Log";
      }
    };
    const fmtTime = (iso: string | null | undefined) => {
      if (!iso) return null;
      const d = new Date(iso);
      return Number.isNaN(d.getTime()) ? null : d.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });
    };
    return (
      <div className="space-y-1.5">
        <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Activity</p>
        <p className="text-xs text-muted-foreground">{activities.length} real step{activities.length === 1 ? "" : "s"} — commands, exit codes and files touched, as the agent did them.</p>
        <ol className="space-y-1 rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
          {activities.map((a) => (
            <li key={a.id} className="flex items-start gap-2 text-xs">
              <span className="shrink-0 rounded border border-border bg-background px-1.5 py-px font-mono text-[10px] text-muted-foreground">{kindLabel(a.kind)}</span>
              {fmtTime(a.createdAt) && <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{fmtTime(a.createdAt)}</span>}
              <span className="min-w-0">
                <span className={a.ok === false ? "font-medium text-destructive" : "text-muted-foreground"}>{a.label}</span>
                {typeof a.durationMs === "number" && <span className="ml-2 font-mono text-[10px] text-muted-foreground">{(a.durationMs / 1000).toFixed(1)}s</span>}
                {a.command && <span className="mt-0.5 block truncate font-mono text-[11px] text-foreground/80">$ {a.command}{typeof a.exitCode === "number" ? `  → exit ${a.exitCode}` : ""}</span>}
                {a.commands && a.commands.length > 0 && (
                  <span className="mt-0.5 block space-y-0.5">
                    {a.commands.slice(0, 4).map((c, i) => (
                      <span key={i} className="block truncate font-mono text-[11px] text-foreground/80">
                        {c.exitCode === 0 ? "✓" : c.exitCode === null ? "…" : "✗"} {c.command} <span className="text-muted-foreground">({typeof c.exitCode === "number" ? `exit ${c.exitCode}, ` : ""}{(c.durationMs / 1000).toFixed(1)}s)</span>
                      </span>
                    ))}
                    {a.commands.length > 4 && <span className="block text-[11px] text-muted-foreground">+{a.commands.length - 4} more command{a.commands.length - 4 === 1 ? "" : "s"}</span>}
                  </span>
                )}
                {a.files && a.files.length > 0 && <span className="mt-0.5 block truncate text-[11px] text-muted-foreground">{a.files.join(", ")}</span>}
                {a.detail && <span className="mt-0.5 block whitespace-pre-wrap text-[11px] text-muted-foreground">{a.detail}</span>}
              </span>
            </li>
          ))}
        </ol>
      </div>
    );
  }
  if (lines.length === 0) return null;
  const summary: string[] = [];
  const gen = (build.buildLog || "").match(/Generated (\d+) files:/);
  if (gen) summary.push(`Generated ${gen[1]} files`);
  if (build.testResults) {
    const passed = build.testResults.results.filter((r) => r.ok).length;
    summary.push(`Tested ${build.testResults.results.length} endpoints · ${passed} passed`);
  }
  const explored = (build.buildLog || "").match(/learned from (\d+) URL/);
  if (explored) summary.push(`Explored ${explored[1]} URLs`);
  if (build.repoUrl) summary.push(`Published to ${build.repoUrl.replace(/^https?:\/\//, "")}`);
  return (
    <div className="space-y-1.5">
      <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Activity</p>
      {summary.length > 0 && <p className="text-xs text-muted-foreground">{summary.join(" · ")}</p>}
      <ol className="space-y-1 rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
        {lines.map((l, i) => (
          <li key={i} className="flex items-start gap-2 text-xs">
            <span className="shrink-0 rounded border border-border bg-background px-1.5 py-px font-mono text-[10px] text-muted-foreground">{classifyLogLine(l.text)}</span>
            {l.time && <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{l.time}</span>}
            <span className="min-w-0 text-muted-foreground">{l.text}</span>
          </li>
        ))}
      </ol>
      <p className="text-[11px] text-muted-foreground">No structured activity rows for this build yet — these rows are lines from its own log. New builds record every step with its command, exit code and files touched.</p>
    </div>
  );
}

// Confirm / cancel card. Awaiting confirmation: the plan is shown with
// its resources and endpoints, and nothing is built, published or
// deployed until the user confirms. In flight: Cancel stops the build
// at its next safe point (before the next publish/deploy step).
// Cancelling: a waiting note — the pipeline finalises it itself.
function ConfirmBuildCard({ build, onDone }: { build: AgentBuild; onDone: () => void }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState("");
  const act = async (kind: "confirm" | "cancel" | "publish") => {
    setBusy(kind);
    try {
      await apiFetch(`/api/agent-bera/builds/${build.id}/${kind}`, { method: "POST" });
      toast({
        title: kind === "confirm" ? "Build confirmed" : kind === "publish" ? "Publishing" : "Build cancelled",
        description: kind === "confirm"
          ? "Agent Bera is now generating, testing, publishing and deploying your app — watch the activity below."
          : kind === "publish"
            ? "Publishing the previewed app to your GitHub and deploying it — watch the activity below."
            : "Nothing was built, published or deployed.",
      });
      onDone();
    } catch (err: any) {
      toast({ title: kind === "confirm" ? "Could not confirm" : kind === "publish" ? "Could not publish" : "Could not cancel", description: err?.error || "Try again.", variant: "destructive" });
    } finally { setBusy(""); }
  };
  if (build.status === "awaiting_confirm") {
    return (
      <div className="space-y-2 rounded-lg border border-primary/40 bg-primary/5 px-3 py-3">
        <p className="text-sm font-medium">Plan ready — confirm to build</p>
        <p className="text-xs text-muted-foreground">
          {build.plan?.appName ? `${build.plan.appName} — ` : ""}
          {build.plan ? `${build.plan.resources?.length ?? 0} resource(s), ${build.plan.endpoints?.length ?? 0} API endpoint(s)` : "The plan is still being written…"}
          {build.plan?.summary ? ` — ${build.plan.summary}` : ""}
        </p>
        {build.plan?.endpoints && build.plan.endpoints.length > 0 && (
          <p className="text-xs text-muted-foreground">API: {build.plan.endpoints.map((e) => `${e.method} ${e.path}`).join(" · ")}</p>
        )}
        <p className="text-xs text-muted-foreground">Confirming runs the full pipeline: generate → test in a sandbox → publish to your GitHub → deploy on BERAHOST → live check. Nothing is published or deployed until you confirm.</p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          <Button size="sm" onClick={() => act("confirm")} disabled={busy !== ""}>
            {busy === "confirm" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Check className="mr-2 h-4 w-4" />}
            Confirm &amp; build
          </Button>
          <Button size="sm" variant="outline" onClick={() => act("cancel")} disabled={busy !== ""}>
            {busy === "cancel" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Cancel
          </Button>
        </div>
      </div>
    );
  }
  if (build.status === "awaiting_preview") {
    return (
      <div className="space-y-2 rounded-lg border border-primary/40 bg-primary/5 px-3 py-3">
        <p className="text-sm font-medium">Preview ready — try it before it goes live</p>
        <p className="text-xs text-muted-foreground">
          The app passed its endpoint tests and is running in a local preview — this is the real app, not a screenshot.
          {build.previewExpiresAt ? ` The preview stays up until ${new Date(build.previewExpiresAt).toLocaleTimeString()}.` : ""}
        </p>
        <p className="text-xs text-muted-foreground">Nothing is published to GitHub or deployed yet. Open the preview, click through it, then publish if you are happy — or cancel and nothing ships.</p>
        <div className="flex flex-wrap items-center gap-2 pt-1">
          {build.previewUrl && (
            <a href={build.previewUrl} target="_blank" rel="noreferrer">
              <Button size="sm" variant="outline">
                <ExternalLink className="mr-2 h-4 w-4" />
                Open preview
              </Button>
            </a>
          )}
          <Button size="sm" onClick={() => act("publish")} disabled={busy !== ""}>
            {busy === "publish" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <Check className="mr-2 h-4 w-4" />}
            Publish &amp; deploy
          </Button>
          <Button size="sm" variant="outline" onClick={() => act("cancel")} disabled={busy !== ""}>
            {busy === "cancel" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Cancel
          </Button>
        </div>
      </div>
    );
  }
  if (isWorking(build.status)) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" variant="outline" onClick={() => act("cancel")} disabled={busy !== ""}>
          {busy === "cancel" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
          Cancel build
        </Button>
        <span className="text-xs text-muted-foreground">
          {build.status === "cancelling" ? "Cancelling — stopping at the next safe point, before the next publish or deploy step." : "Stops the build before its next step — nothing after the cancel point is published or deployed."}
        </span>
      </div>
    );
  }
  return null;
}

// Explicit stage timeline: every stage as its own row with its evidence
// (endpoint-test score on Verify, repo on Publish, deployment state on
// Deploy, live URL on Live), so Verification and Publish are visible
// stages rather than details buried under the stepper.
function StageTimeline({ build }: { build: AgentBuild }) {
  const failed = build.status === "failed";
  const live = build.status === "live";
  const currentIdx = failed ? failedStageIdx(build) : STAGES.indexOf(build.status as any);
  if (!failed && !live && currentIdx < 0) return null;
  const evidence = (s: string): string | null => {
    if (s === "testing" && build.testResults) {
      const passed = build.testResults.results.filter((r) => r.ok).length;
      return `${passed}/${build.testResults.results.length} endpoint tests passed`;
    }
    if (s === "awaiting_preview" && build.previewUrl) return `Local preview: ${build.previewUrl.replace(/^https?:\/\//, "")}`;
    if (s === "publishing" && build.repoUrl) return build.repoUrl.replace(/^https?:\/\//, "");
    if (s === "deploying" && build.deploymentStatus) return `Deployment ${build.deploymentStatus}`;
    if (s === "verifying" && build.liveCheck) return build.liveCheck.ok ? "Live check passed" : "Live check found problems";
    if (s === "live" && build.publicUrl) return build.publicUrl.replace(/^https?:\/\//, "");
    return null;
  };
  return (
    <ol className="space-y-1">
      {STAGES.map((s, i) => {
        const done = live ? true : i < currentIdx;
        const isCurrent = !failed && !live && i === currentIdx;
        const isFailed = failed && i === currentIdx;
        const ev = evidence(s);
        return (
          <li key={s} className="flex items-start gap-2 text-xs">
            {isFailed ? <AlertCircle className="mt-px h-3.5 w-3.5 shrink-0 text-destructive" />
              : done ? <CheckCircle2 className="mt-px h-3.5 w-3.5 shrink-0 text-accent" />
              : isCurrent ? <Loader2 className="mt-px h-3.5 w-3.5 shrink-0 animate-spin text-primary" />
              : <span className="mt-px flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full border border-border text-[9px] text-muted-foreground">{i + 1}</span>}
            <span className={isFailed ? "font-medium text-destructive" : isCurrent ? "font-medium text-primary" : done ? "" : "text-muted-foreground"}>
              {STAGE_LABELS[s]}
              {isFailed ? " — failed here" : isCurrent ? " — in progress" : ""}
              {ev ? <span className="text-muted-foreground"> — {ev}</span> : null}
            </span>
          </li>
        );
      })}
    </ol>
  );
}

function BuildActions({ build, onDone }: { build: AgentBuild; onDone: () => void }) {
  const { toast } = useToast();
  const [instruction, setInstruction] = useState("");
  const [envText, setEnvText] = useState("");
  const [useBuiltinDb, setUseBuiltinDb] = useState(false);
  const [busy, setBusy] = useState("");
  const rootId = build.parentId ?? build.id;

  const submitEdit = async () => {
    if (instruction.trim().length < 3) { toast({ title: "Describe the change", description: "A short sentence is enough — e.g. 'make the header dark blue'.", variant: "destructive" }); return; }
    setBusy("edit");
    try {
      await apiFetch(`/api/agent-bera/builds/${rootId}/edit`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ instruction: instruction.trim() }) });
      setInstruction("");
      toast({ title: "Edit started", description: "Agent Bera is applying your change, re-testing the APIs, then updating the live app." });
      onDone();
    } catch (err: any) { toast({ title: "Edit could not start", description: err?.error || "Try again.", variant: "destructive" }); }
    finally { setBusy(""); }
  };

  const saveEnv = async () => {
    const envVars: Record<string, string> = {};
    for (const line of envText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      const key = eq > 0 ? trimmed.slice(0, eq).trim() : "";
      if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) { toast({ title: "Check your variables", description: `Each line must look like KEY=value — "${trimmed.slice(0, 40)}" doesn't.`, variant: "destructive" }); return; }
      envVars[key] = trimmed.slice(eq + 1).trim();
    }
    setBusy("env");
    try {
      await apiFetch(`/api/agent-bera/builds/${rootId}/env`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ envVars }) });
      setEnvText("");
      toast({ title: "Variables saved", description: "The app is restarting with the new variables." });
      onDone();
    } catch (err: any) { toast({ title: "Variables not saved", description: err?.error || "Try again.", variant: "destructive" }); }
    finally { setBusy(""); }
  };

  return (
    <div className="space-y-3 border-t border-border pt-3">
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={instruction}
          onChange={(e) => setInstruction(e.target.value)}
          placeholder="Edit this app — e.g. add a phone field to orders, make the header dark…"
          className="min-w-64 flex-1 rounded-md border border-input bg-background px-3 py-2 text-sm"
          maxLength={1000}
        />
        <Button size="sm" onClick={submitEdit} disabled={busy === "edit"}>
          {busy === "edit" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <WandSparkles className="mr-2 h-4 w-4" />}
          Edit app
        </Button>
      </div>
      <details>
        <summary className="cursor-pointer text-xs text-muted-foreground">Environment variables</summary>
        <div className="mt-2 space-y-2">
          <Textarea
            value={envText}
            onChange={(e) => setEnvText(e.target.value)}
            placeholder={"KEY=value — one per line"}
            rows={3}
            className="font-mono text-xs"
          />
          <p className="text-xs text-muted-foreground">Saving REPLACES all of the app's variables and restarts it. Values are never shown anywhere, so re-enter every variable you want to keep{build.builtinDb ? " (the built-in DATABASE_URL is kept automatically)" : ""}. Current names: {(build.envVarKeys || []).join(", ") || "none"}.</p>
          <Button size="sm" variant="outline" onClick={saveEnv} disabled={busy === "env"}>
            {busy === "env" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}
            Save variables & restart
          </Button>
        </div>
      </details>
    </div>
  );
}

// Redeploy (live builds) and Retry (pre-publish failures) — the two
// ways an existing build card moves again without creating anything
// new. Redeploy re-clones the build's existing repository into its
// existing deployment (the web-deployments Start machinery); Retry
// re-runs the pipeline on the same build row, so a repository is only
// ever created by the run that passes. A failed build that already
// published gets neither button — it is changed with Edit and
// restarted with Redeploy once live.
function BuildLifecycleActions({ build, onDone }: { build: AgentBuild; onDone: () => void }) {
  const { toast } = useToast();
  const [busy, setBusy] = useState("");
  const [note, setNote] = useState("");
  const deploymentBusy = build.deploymentStatus === "queued" || build.deploymentStatus === "building";
  const repoShort = build.repoUrl ? build.repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//, "").replace(/\/$/, "") : "";

  useEffect(() => {
    if (note && build.deploymentStatus === "running") setNote("");
  }, [build.deploymentStatus, note]);

  const redeploy = async () => {
    setBusy("redeploy");
    try {
      await apiFetch(`/api/agent-bera/builds/${build.id}/redeploy`, { method: "POST" });
      setNote(`Redeploying — fresh clone of ${repoShort || "the repository"}`);
      toast({ title: "Redeploy started", description: "BERAHOST is re-cloning the repository and restarting the app. No new repository is created." });
      onDone();
    } catch (err: any) { toast({ title: "Redeploy could not start", description: err?.error || "Try again.", variant: "destructive" }); }
    finally { setBusy(""); }
  };

  const retry = async () => {
    setBusy("retry");
    try {
      await apiFetch(`/api/agent-bera/builds/${build.id}/retry`, { method: "POST" });
      toast({ title: "Build restarted", description: "Agent Bera is running the same build again on this card — watch the console." });
      onDone();
    } catch (err: any) { toast({ title: "Retry could not start", description: err?.error || "Try again.", variant: "destructive" }); }
    finally { setBusy(""); }
  };

  if (build.status === "live" && build.webDeploymentId) {
    return (
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button size="sm" variant="outline" onClick={redeploy} disabled={busy === "redeploy" || deploymentBusy}>
          {busy === "redeploy" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RefreshCw className="mr-2 h-4 w-4" />}
          Redeploy
        </Button>
        <span className="text-xs text-muted-foreground">
          {note || (deploymentBusy ? `Redeploying — fresh clone of ${repoShort || "the repository"}…` : "Restarts the app from a fresh clone of its repository — no new repository is created.")}
        </span>
      </div>
    );
  }
  if ((build.status === "failed" || build.status === "cancelled") && !build.repoUrl) {
    return (
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button size="sm" variant="outline" onClick={retry} disabled={busy === "retry"}>
          {busy === "retry" ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <RotateCcw className="mr-2 h-4 w-4" />}
          Retry build
        </Button>
        <span className="text-xs text-muted-foreground">Runs the same build again on this card — a repository is only created by the run that passes.</span>
      </div>
    );
  }
  if (build.status === "failed" && build.repoUrl) {
    return <p className="border-t border-border pt-3 text-xs text-muted-foreground">Published already — use Edit or Redeploy.</p>;
  }
  return null;
}

type AgentTaskPlan = {
  title: string;
  goal: string;
  mode: string;
  riskLevel: string;
  steps: Array<{ title: string; toolName?: string | null; expectedOutput?: string }>;
  approvalRequirements?: string[];
  validationCriteria?: string[];
  executable?: boolean;
  unavailableReason?: string | null;
};
type AgentTaskInfo = { id: number; state: string; mode?: string | null; title: string; result?: any; error?: string | null };

// Phase 8 (additive): human-readable explanations for the agent
// platform's typed error codes, so the task/memory/artifact panels
// never show a raw code to the user. Unknown errors pass through
// unchanged (they are already prose from the API).
const AGENT_ERROR_EXPLANATIONS: Record<string, string> = {
  ILLEGAL_TRANSITION: "That action is not allowed while the task is in its current state. Refresh the task and try again from its current step.",
  MEMORY_SECRET_REJECTED: "That memory looks like it contains a secret (a token, password or API key), so it was not saved. Secrets are never stored in memory — remove the secret and try again.",
  ARTIFACT_UNSUPPORTED: "That kind of file cannot be produced in this environment yet, so nothing was created. Text, Markdown, JSON and CSV files are supported.",
  ARTIFACT_VALIDATION: "The file content was not valid for its kind (for example, JSON that does not parse), so nothing was saved.",
  TASK_NOT_FOUND: "That task could not be found — it may belong to another account or may have been removed.",
  RATE_LIMITED: "Too many agent requests in a short time. Wait a few seconds and try again.",
  TOOL_ADMIN_ONLY: "Shell, file and git tools are admin-only on this platform, so that call was not run.",
  SANDBOX_ESCAPE: "That path points outside the task's sandboxed workspace, so it was blocked.",
  SANDBOX_PROTECTED: "That file is protected (environment files, keys and credentials cannot be read or changed), so it was blocked.",
  SANDBOX_DENIED: "That command is on the safety deny list, so it was not run.",
  GIT_FORCE_PUSH_REJECTED: "Force-push is never allowed from the agent, so that push was not run.",
  LOCK_HELD: "Another task is already changing this project. Wait for it to finish, then try again.",
  TOOL_TIMEOUT: "The tool took too long and was stopped. The task can be retried.",
};
function explainAgentError(err: any): string {
  const raw = typeof err === "string" ? err : (err?.error || err?.message || "");
  const code = (err && typeof err === "object" && typeof err.code === "string") ? err.code : null;
  if (code && AGENT_ERROR_EXPLANATIONS[code]) return AGENT_ERROR_EXPLANATIONS[code];
  if (typeof raw === "string") {
    for (const [c, text] of Object.entries(AGENT_ERROR_EXPLANATIONS)) {
      if (raw.includes(c)) return text;
    }
    if (raw) return raw;
  }
  return "Try again.";
}

type AgentArtifactInfo = { id: number; taskId: number; kind: string; name: string; sizeBytes: number; mime: string; createdAt?: string | null; downloadUrl: string };

// Phase 7 (additive): the artifacts a task produced — name, kind,
// size and a download link (the API ownership-checks every download).
// Renders nothing when the task has no artifacts.
function AgentArtifactsList({ taskId, refreshKey }: { taskId: number; refreshKey: string }) {
  const [items, setItems] = useState<AgentArtifactInfo[]>([]);
  useEffect(() => {
    let live = true;
    apiFetch(`/api/agent/tasks/${taskId}/artifacts`)
      .then((rows: any) => { if (live && Array.isArray(rows)) setItems(rows); })
      .catch(() => { if (live) setItems([]); });
    return () => { live = false; };
  }, [taskId, refreshKey]);
  if (items.length === 0) return null;
  return (
    <div className="space-y-1 rounded-md border p-3">
      <p className="text-sm font-medium">Artifacts</p>
      <ul className="space-y-1 text-sm">
        {items.map((a) => (
          <li key={a.id} className="flex flex-wrap items-center gap-2">
            <span className="font-medium">{a.name}</span>
            <Badge variant="outline">{a.kind}</Badge>
            <span className="text-muted-foreground">{a.sizeBytes} bytes</span>
            <a className="text-primary underline" href={a.downloadUrl}>Download</a>
          </li>
        ))}
      </ul>
    </div>
  );
}

// Phase 3 (additive): general task composer + plan viewer over the
// /api/agent/* platform surface. The whole section hides itself when
// the capabilities endpoint does not answer (the agent_platform_v1
// flag is off — the namespace 404s), so the page is unchanged then.
function AgentTaskPanel() {
  const { toast } = useToast();
  const [enabled, setEnabled] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [plan, setPlan] = useState<AgentTaskPlan | null>(null);
  const [task, setTask] = useState<AgentTaskInfo | null>(null);
  const [question, setQuestion] = useState<string | null>(null);
  const [reply, setReply] = useState<string | null>(null);

  useEffect(() => {
    apiFetch("/api/agent/capabilities")
      .then((caps: any) => setEnabled(Boolean(caps?.features?.planner)))
      .catch(() => setEnabled(false));
  }, []);

  if (!enabled) return null;

  const doPlan = async () => {
    if (prompt.trim().length < 3) return;
    setBusy(true); setQuestion(null); setReply(null);
    try {
      const r = await apiFetch("/api/agent/plan", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: prompt.trim() }) });
      if (r.needsClarification) { setPlan(null); setQuestion(r.question); }
      else { setPlan(r.plan); setTask(null); }
    } catch (err: any) { toast({ title: "Planning failed", description: explainAgentError(err), variant: "destructive" }); }
    finally { setBusy(false); }
  };

  const doCreate = async () => {
    if (prompt.trim().length < 3) return;
    setBusy(true); setQuestion(null); setReply(null);
    try {
      const r = await apiFetch("/api/agent/tasks/from-prompt", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: prompt.trim() }) });
      setTask(r.task); setPlan(r.plan ?? null);
      if (r.status === "needs_input") setQuestion(r.question);
    } catch (err: any) { toast({ title: "Task could not be created", description: explainAgentError(err), variant: "destructive" }); }
    finally { setBusy(false); }
  };

  const doExecute = async () => {
    if (!task) return;
    setBusy(true);
    try {
      const r = await apiFetch(`/api/agent/tasks/${task.id}/execute`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      setTask(r.task); setPlan(r.plan ?? plan);
      if (r.error) toast({ title: "Task did not execute", description: explainAgentError(r.error), variant: "destructive" });
    } catch (err: any) { toast({ title: "Execution failed", description: explainAgentError(err), variant: "destructive" }); }
    finally { setBusy(false); }
  };

  const doChat = async () => {
    if (prompt.trim().length < 3) return;
    setBusy(true); setQuestion(null);
    try {
      const r = await apiFetch("/api/agent/chat", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message: prompt.trim() }) });
      setReply(r.reply); setTask(r.task); setPlan(r.task?.plan ?? null);
    } catch (err: any) { toast({ title: "Chat handoff failed", description: explainAgentError(err), variant: "destructive" }); }
    finally { setBusy(false); }
  };

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">Ask Agent Bera to do something</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">General tasks: ask a question, research a source, or hand work to the durable task system. Non-trivial work is planned first — inspect the plan, then execute. Chat answers and status text only ever describe work the task system actually recorded.</p>
        <Textarea value={prompt} onChange={(e) => setPrompt(e.target.value)} placeholder="e.g. What is a SACCO? — or: Research https://example.com and summarise it — or: Create a task that echoes 'hello'" rows={3} maxLength={4000} />
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" onClick={doPlan} disabled={busy}>Plan only</Button>
          <Button type="button" variant="outline" onClick={doCreate} disabled={busy}>Create task</Button>
          <Button type="button" onClick={doChat} disabled={busy}>{busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : null}Ask / hand off</Button>
          {task && task.state === "planning" && <Button type="button" onClick={doExecute} disabled={busy}>Execute task #{task.id}</Button>}
        </div>
        {question && <p className="rounded-md border border-primary/30 bg-primary/10 p-3 text-sm">{question}</p>}
        {reply && <p className="whitespace-pre-wrap rounded-md border bg-muted/40 p-3 text-sm">{reply}</p>}
        {task && (
          <p className="text-sm">Task <span className="font-medium">#{task.id}</span> — <Badge variant="outline">{task.state}</Badge>{task.mode ? <span className="text-muted-foreground"> · mode: {task.mode}</span> : null}
            {task.result?.summary ? <span className="block pt-1 text-muted-foreground">{task.result.summary}</span> : null}
            {task.result?.answer ? <span className="block whitespace-pre-wrap pt-1">{task.result.answer}</span> : null}
            {task.error ? <span className="block pt-1 text-destructive">{explainAgentError(task.error)}</span> : null}
          </p>
        )}
        {task && <AgentArtifactsList taskId={task.id} refreshKey={task.state} />}
        {plan && (
          <div className="space-y-2 rounded-md border p-3">
            <p className="text-sm font-medium">{plan.title} <Badge variant="outline">{plan.mode}</Badge> <Badge variant="outline">risk: {plan.riskLevel}</Badge></p>
            <p className="text-sm text-muted-foreground">{plan.goal}</p>
            {plan.executable === false && <p className="text-sm text-destructive">Not executable here: {plan.unavailableReason}</p>}
            {plan.steps.length > 0 && (
              <ol className="list-decimal space-y-1 pl-5 text-sm">
                {plan.steps.map((s, i) => <li key={i}>{s.title}{s.toolName ? <span className="text-muted-foreground"> · tool: {s.toolName}</span> : null}{s.expectedOutput ? <span className="block text-muted-foreground">{s.expectedOutput}</span> : null}</li>)}
              </ol>
            )}
            {plan.validationCriteria && plan.validationCriteria.length > 0 && (
              <div className="text-sm"><span className="font-medium">Validation:</span><ul className="list-disc pl-5 text-muted-foreground">{plan.validationCriteria.map((c, i) => <li key={i}>{c}</li>)}</ul></div>
            )}
            {plan.approvalRequirements && plan.approvalRequirements.length > 0 && (
              <div className="text-sm"><span className="font-medium">Approvals required:</span><ul className="list-disc pl-5 text-muted-foreground">{plan.approvalRequirements.map((c, i) => <li key={i}>{c}</li>)}</ul></div>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}

type AgentMemoryEntry = { id: number; scope: "project" | "user"; projectRef?: string | null; kind?: string | null; content: string; source: string; createdAt?: string | null };
const PROJECT_MEMORY_KINDS = ["architecture", "tech", "repo", "deployment", "decision", "issue", "env"];

// Phase 4 (additive): memory viewer/editor over /api/agent/memory.
// Lists the signed-in user's own project + user memory, and supports
// add / edit / hard-delete. User memory is recorded from explicit
// input only; the server secret-scans every write and rejects
// credential-shaped content (the error is shown verbatim). The whole
// section hides itself when the capabilities endpoint does not
// report memory (the agent_platform_v1 flag is off).
function AgentMemoryPanel() {
  const { toast } = useToast();
  const [enabled, setEnabled] = useState(false);
  const [entries, setEntries] = useState<AgentMemoryEntry[]>([]);
  const [scope, setScope] = useState<"project" | "user">("user");
  const [projectRef, setProjectRef] = useState("");
  const [kind, setKind] = useState("decision");
  const [content, setContent] = useState("");
  const [editing, setEditing] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);

  const load = () => apiFetch("/api/agent/memory")
    .then((r: any) => setEntries([...(r.project || []), ...(r.user || [])]))
    .catch(() => { /* keep last snapshot */ });

  useEffect(() => {
    apiFetch("/api/agent/capabilities")
      .then((caps: any) => { if (caps?.features?.memory) { setEnabled(true); load(); } })
      .catch(() => setEnabled(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!enabled) return null;

  const keyOf = (e: AgentMemoryEntry) => `${e.scope}:${e.id}`;

  const doAdd = async () => {
    if (content.trim().length < 1) return;
    if (scope === "project" && projectRef.trim().length < 1) { toast({ title: "Project reference needed", description: "Project memory needs the project it belongs to (a repo name, build id, or deployment).", variant: "destructive" }); return; }
    setBusy(true);
    try {
      await apiFetch("/api/agent/memory", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(scope === "project" ? { scope, projectRef: projectRef.trim(), kind, content: content.trim() } : { scope, content: content.trim() }) });
      setContent("");
      load();
    } catch (err: any) { toast({ title: "Memory not saved", description: explainAgentError(err), variant: "destructive" }); }
    finally { setBusy(false); }
  };

  const doSaveEdit = async (entry: AgentMemoryEntry) => {
    const next = (editing[keyOf(entry)] ?? "").trim();
    if (!next) return;
    setBusy(true);
    try {
      await apiFetch(`/api/agent/memory/${entry.id}?scope=${entry.scope}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ content: next }) });
      setEditing((prev) => { const copy = { ...prev }; delete copy[keyOf(entry)]; return copy; });
      load();
    } catch (err: any) { toast({ title: "Edit not saved", description: explainAgentError(err), variant: "destructive" }); }
    finally { setBusy(false); }
  };

  const doDelete = async (entry: AgentMemoryEntry) => {
    setBusy(true);
    try {
      await apiFetch(`/api/agent/memory/${entry.id}?scope=${entry.scope}`, { method: "DELETE" });
      load();
    } catch (err: any) { toast({ title: "Delete failed", description: explainAgentError(err), variant: "destructive" }); }
    finally { setBusy(false); }
  };

  return (
    <Card>
      <CardHeader><CardTitle className="text-base">What Agent Bera remembers</CardTitle></CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">Your memory, in your control: project facts and decisions are used when planning work on that project, and user memory holds preferences you state explicitly. Nothing is inferred, and anything that looks like a credential is refused — memory never stores secrets. Deleting an entry removes it for good.</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant={scope === "user" ? "default" : "outline"} onClick={() => setScope("user")} disabled={busy}>About me</Button>
          <Button type="button" variant={scope === "project" ? "default" : "outline"} onClick={() => setScope("project")} disabled={busy}>About a project</Button>
          {scope === "project" && (
            <>
              <Input value={projectRef} onChange={(e) => setProjectRef(e.target.value)} placeholder="Project ref (repo, build id…)" className="w-56" maxLength={255} />
              <select value={kind} onChange={(e) => setKind(e.target.value)} className="rounded-md border border-input bg-background px-2 py-1 text-sm">
                {PROJECT_MEMORY_KINDS.map((k) => <option key={k} value={k}>{k}</option>)}
              </select>
            </>
          )}
        </div>
        <Textarea value={content} onChange={(e) => setContent(e.target.value)} placeholder={scope === "project" ? "e.g. Decided: payments go through M-Pesa only, no card checkout." : "e.g. I prefer Kiswahili summaries."} rows={2} maxLength={4000} />
        <Button type="button" onClick={doAdd} disabled={busy}>Remember this</Button>
        {entries.length === 0 && <p className="text-sm text-muted-foreground">Nothing remembered yet.</p>}
        <ul className="space-y-2">
          {entries.map((entry) => (
            <li key={keyOf(entry)} className="rounded-md border p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline">{entry.scope === "project" ? `project · ${entry.projectRef}` : "about me"}</Badge>
                {entry.kind && <Badge variant="outline">{entry.kind}</Badge>}
                <span className="text-xs text-muted-foreground">source: {entry.source}</span>
              </div>
              {editing[keyOf(entry)] !== undefined ? (
                <div className="mt-2 space-y-2">
                  <Textarea value={editing[keyOf(entry)]} onChange={(e) => setEditing((prev) => ({ ...prev, [keyOf(entry)]: e.target.value }))} rows={2} maxLength={4000} />
                  <div className="flex gap-2">
                    <Button type="button" size="sm" onClick={() => doSaveEdit(entry)} disabled={busy}>Save</Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => setEditing((prev) => { const copy = { ...prev }; delete copy[keyOf(entry)]; return copy; })}>Cancel</Button>
                  </div>
                </div>
              ) : (
                <>
                  <p className="whitespace-pre-wrap pt-1">{entry.content}</p>
                  <div className="flex gap-2 pt-2">
                    <Button type="button" size="sm" variant="outline" onClick={() => setEditing((prev) => ({ ...prev, [keyOf(entry)]: entry.content }))} disabled={busy}>Edit</Button>
                    <Button type="button" size="sm" variant="outline" onClick={() => doDelete(entry)} disabled={busy}>Delete</Button>
                  </div>
                </>
              )}
            </li>
          ))}
        </ul>
      </CardContent>
    </Card>
  );
}

export default function AgentBeraPage() {
  const { toast } = useToast();
  const [builds, setBuilds] = useState<AgentBuild[]>([]);
  const [prompt, setPrompt] = useState("");
  const [apiUrl, setApiUrl] = useState("");
  const [envText, setEnvText] = useState("");
  const [useBuiltinDb, setUseBuiltinDb] = useState(false);
  const [busy, setBusy] = useState(false);
  const [githubConnected, setGithubConnected] = useState<boolean | null>(null);
  const [githubLogin, setGithubLogin] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);

  const load = () => apiFetch("/api/agent-bera/builds").then(setBuilds).catch(() => { /* keep last snapshot */ });
  const loadGithub = async () => {
    try {
      const status = await apiFetch("/api/github/status");
      setGithubConnected(Boolean(status.connected));
      setGithubLogin(status.login || null);
    } catch { setGithubConnected(false); }
  };

  useEffect(() => {
    load();
    loadGithub();
  }, []);

  // Live stream, not polling: one EventSource per open task. The server
  // pushes status/activity events as the agent works (plan, command
  // finished, test results, publish, deploy, live); every event refreshes
  // the list, and EventSource reconnects automatically, resuming from
  // its last event id. No interval, no 2s/4s polling loop.
  const anyActive = builds.some((b) => isWorking(b.status));

  // The first build still in flight drives this page's living face and
  // is broadcast to the Bera Guide, which mirrors the working state
  // (fast ring, typing dots, stage) in its corner of every page.
  const activeBuild = builds.find(b => isWorking(b.status));
  useEffect(() => {
    const detail = activeBuild ? { active: true, stage: activeBuild.status } : { active: false };
    try {
      if (activeBuild) sessionStorage.setItem("bera-build-activity", JSON.stringify({ ...detail, ts: Date.now() }));
      else sessionStorage.removeItem("bera-build-activity");
    } catch { /* storage unavailable — the event below still lands */ }
    window.dispatchEvent(new CustomEvent("bera-build-activity", { detail }));
  }, [activeBuild?.id, activeBuild?.status]);

  // The open task: the one the user clicked in the history list, else the
  // build still in flight, else the newest build.
  const selected = builds.find((b) => b.id === selectedId) ?? activeBuild ?? builds[0] ?? null;

  // Live stream for the open task (see the note above: EventSource, not
  // polling). Subscribes to the selected build — or the one still in
  // flight — and refreshes the list on every event the server pushes.
  const streamBuildId = selected?.id ?? activeBuild?.id ?? null;
  useEffect(() => {
    if (!streamBuildId) return;
    const es = new EventSource(`/api/agent-bera/builds/${streamBuildId}/events`);
    const refresh = () => load();
    for (const type of ["status", "plan", "command.finished", "file.written", "test.result", "build.result", "error", "preview", "publish", "deploy", "live", "activity"]) {
      es.addEventListener(type, refresh);
    }
    return () => es.close();
  }, [streamBuildId]);
  const newTask = () => {
    const el = document.getElementById("agent-bera-composer") as HTMLTextAreaElement | null;
    el?.scrollIntoView({ behavior: "smooth", block: "center" });
    el?.focus();
  };

  const connectGithub = () => { window.location.href = `${BASE}api/auth/github?mode=connect&returnTo=/agent-bera`; };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (prompt.trim().length < 8) {
      toast({ title: "Describe your website", description: "A sentence or two is enough — what is it for, and what should it show?", variant: "destructive" });
      return;
    }
    const envVars: Record<string, string> = {};
    for (const line of envText.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const eq = trimmed.indexOf("=");
      const key = eq > 0 ? trimmed.slice(0, eq).trim() : "";
      if (!key || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) {
        toast({ title: "Check your variables", description: `Each line must look like KEY=value — "${trimmed.slice(0, 40)}" doesn't.`, variant: "destructive" });
        return;
      }
      envVars[key] = trimmed.slice(eq + 1).trim();
    }
    setBusy(true);
    try {
      await apiFetch("/api/agent-bera/builds", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ prompt: prompt.trim(), ...(Object.keys(envVars).length ? { envVars } : {}), ...(useBuiltinDb ? { useBuiltinDb: true } : {}), ...(apiUrl.trim() ? { apiUrl: apiUrl.trim() } : {}) }) });
      setPrompt("");
      setEnvText("");
      setUseBuiltinDb(false);
      toast({ title: "Agent Bera is planning your app", description: "Review the plan below, then confirm to build — nothing is published or deployed until you confirm." });
      await load();
      setSelectedId(null);
    } catch (err: any) {
      toast({ title: "Build could not start", description: err?.error || "Try again.", variant: "destructive" });
    } finally { setBusy(false); }
  };

  return (
    <div className="space-y-6">
      <style>{`
        @keyframes agent-bera-float { 0%, 100% { transform: translateY(0) rotate(0deg); } 50% { transform: translateY(-3px) rotate(6deg); } }
        @keyframes agent-bera-shimmer { 0% { transform: translateX(-120%) skewX(-18deg); } 100% { transform: translateX(240%) skewX(-18deg); } }
        @keyframes agent-bera-ping { 0% { transform: scale(1); opacity: .7; } 80%, 100% { transform: scale(2.4); opacity: 0; } }
        .agent-bera-mark { position: relative; overflow: hidden; }
        .agent-bera-mark::after { content: ""; position: absolute; top: 0; bottom: 0; width: 45%; background: linear-gradient(90deg, transparent, rgba(255,255,255,.45), transparent); animation: agent-bera-shimmer 2.8s ease-in-out infinite; }
        .agent-bera-mark svg { animation: agent-bera-float 3.2s ease-in-out infinite; }
        .agent-bera-dot { animation: agent-bera-ping 1.8s cubic-bezier(0, 0, .2, 1) infinite; }
      `}</style>
      <div>
        <h1 className="flex items-center gap-2.5 text-2xl font-bold tracking-tight">
          <AgentFace size={40} working={!!activeBuild} />
          Agent Bera
        </h1>
        {activeBuild && (
          <p className="mt-1 flex items-center gap-2 text-sm text-primary">
            Agent Bera is working — {STAGE_LABELS[activeBuild.status] || activeBuild.status} <TypingDots />
          </p>
        )}
        <p className="text-muted-foreground mt-1">Describe the app you want in plain language. Agent Bera plans it, writes the full-stack code (Node/Express backend + API-driven frontend), boots it in a sandbox and tests every API endpoint before anything is published, then deploys it here on BERAHOST and checks the live result.</p>
      </div>

      <AgentTaskPanel />

      <AgentMemoryPanel />

      {githubConnected === false && (
        <Card className="border-primary/30">
          <CardHeader><CardTitle className="flex items-center gap-2 text-base"><Github className="h-5 w-5" /> Connect GitHub first</CardTitle></CardHeader>
          <CardContent className="space-y-3">
            <p className="text-sm text-muted-foreground">Agent Bera publishes every site it builds as a repository in your GitHub account, then deploys it from there — the same flow as GitHub deploy. Connect GitHub once and you're set.</p>
            <Button onClick={connectGithub}><Github className="mr-2 h-4 w-4" /> Connect GitHub</Button>
            <GithubTokenConnect onConnected={() => loadGithub()} />
          </CardContent>
        </Card>
      )}

      <Card>
        <CardHeader><CardTitle className="text-base">What should Agent Bera build?</CardTitle></CardHeader>
        <CardContent>
          <form onSubmit={submit} className="space-y-3">
            <Textarea
              id="agent-bera-composer"
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="e.g. An inventory app for my shop — products API with prices in KES, add/list products from the page, low-stock view"
              rows={4}
              maxLength={2000}
              disabled={githubConnected === false}
            />
            <div className="space-y-1.5">
              <label className="text-sm font-medium" htmlFor="agent-bera-env">Environment variables <span className="font-normal text-muted-foreground">(optional)</span></label>
              <Textarea
                id="agent-bera-env"
                value={envText}
                onChange={(e) => setEnvText(e.target.value)}
                placeholder={"DATABASE_URL=postgres://user:pass@host:5432/dbname\nAPI_KEY=..."}
                rows={3}
                disabled={githubConnected === false}
                className="font-mono text-xs"
              />
              <p className="text-xs text-muted-foreground">One KEY=value per line. Give the app a real database with DATABASE_URL (Postgres) and the agent will code against it, run its endpoint tests with these variables, and deploy with them. Values are stored with the deployment and never shown again — only the names appear on the build.</p>
            </div>
            <label className="flex items-start gap-2 text-sm">
              <input type="checkbox" checked={useBuiltinDb} onChange={(e) => setUseBuiltinDb(e.target.checked)} disabled={githubConnected === false} className="mt-0.5" />
              <span>Give my app a <span className="font-medium">built-in database</span> <span className="text-muted-foreground">— BERAHOST provisions an isolated Postgres database for the app, so its data survives restarts. No DATABASE_URL needed.</span></span>
            </label>
            <div className="space-y-1">
              <label className="text-sm font-medium">External API <span className="font-normal text-muted-foreground">(optional)</span></label>
              <Input value={apiUrl} onChange={(e) => setApiUrl(e.target.value)} placeholder="https://api.example.com — an API or its docs page" disabled={githubConnected === false} className="font-mono text-xs" />
              <p className="text-xs text-muted-foreground">Building against an existing API? Paste its base URL or documentation page — the agent visits it first, learns what it returns, and codes against the real thing.</p>
            </div>
            <div className="flex items-center gap-3">
              <Button type="submit" disabled={busy || githubConnected === false}>
                {busy ? <Loader2 className="mr-2 h-4 w-4 animate-spin" /> : <WandSparkles className="mr-2 h-4 w-4" />}
                Build it
              </Button>
              <span className="text-xs text-muted-foreground">The finished site counts as one web app on your plan{githubLogin ? <> · publishing to <span className="font-medium">@{githubLogin}</span></> : null}.</span>
            </div>
          </form>
        </CardContent>
      </Card>

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h2 className="text-lg font-semibold">Tasks</h2>
          <Button size="sm" variant="outline" onClick={newTask}>+ New task</Button>
        </div>
        <div className="grid items-start gap-4 lg:grid-cols-[300px_minmax(0,1fr)]">
        <div className="space-y-2">
          {builds.length === 0 ? (
            <p className="text-sm text-muted-foreground">No tasks yet — describe your first website above.</p>
          ) : (
            builds.map((b) => (
              <button key={b.id} type="button" onClick={() => setSelectedId(b.id)} className={`w-full rounded-lg border p-3 text-left ${selected?.id === b.id ? "border-primary/50 bg-primary/5" : "border-border/60 bg-card hover:border-border"}`}>
                <span className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{b.plan?.appName || b.name || "Website"}</span>
                  <Badge variant="outline" className={statusTone(b.status)}>{b.status.toUpperCase()}</Badge>
                </span>
                <span className="mt-1 flex items-center justify-between gap-2 text-xs text-muted-foreground">
                  <span className="truncate">{b.createdAt ? formatShortDate(b.createdAt) : ""}</span>
                  <ElapsedTimer build={b} active={isWorking(b.status)} />
                </span>
                <span className="mt-1 block truncate text-xs text-muted-foreground">{b.prompt}</span>
              </button>
            ))
          )}
        </div>
        <div className="min-w-0 space-y-3">
        {builds.length === 0 && (
          <Card className="border-dashed border-border/70 bg-transparent">
            <CardContent className="py-14 text-center">
              <WandSparkles className="mx-auto h-10 w-10 text-muted-foreground/40" />
              <p className="mt-3 text-sm font-medium">No builds yet</p>
              <p className="mt-1 text-xs text-muted-foreground">Describe your first website above — then watch it being planned, coded, tested and deployed right here.</p>
            </CardContent>
          </Card>
        )}
        {builds.filter((b) => !selected || b.id === selected.id).map((b) => {
          const active = isWorking(b.status);
          return (
            <Card key={b.id} className="overflow-hidden">
              <CardContent className="space-y-4 py-5">
                <div className="space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-base font-semibold">{b.plan?.appName || b.name || "Website"}</span>
                    <Badge variant="outline" className={statusTone(b.status)}>{b.status.toUpperCase()}</Badge>
                    {b.parentId ? <Badge variant="outline">EDIT</Badge> : null}
                    {b.builtinDb ? <Badge variant="outline">BUILT-IN DB</Badge> : null}
                    {(b as any).apiUrl ? <Badge variant="outline">API</Badge> : null}
                    {b.deploymentStatus && b.status !== "live" && <Badge variant="outline" className="border-border text-muted-foreground">DEPLOYMENT: {b.deploymentStatus.toUpperCase()}</Badge>}
                    <span className="ml-auto"><ElapsedTimer build={b} active={active} /></span>
                  </div>
                  <div className="rounded-lg bg-muted/50 px-3 py-2 text-sm">{b.prompt}</div>
                  {b.plan?.summary && <p className="text-xs text-muted-foreground">{b.plan.summary}</p>}
                </div>

                <ConfirmBuildCard build={b} onDone={load} />

                <StageStepper build={b} />

                <StageTimeline build={b} />

                <ActivityTimeline build={b} />

                {b.error && (
                  <p className="rounded-lg border border-destructive/30 bg-destructive/10 px-3 py-2 text-sm text-destructive">{b.error}</p>
                )}

                {b.plan?.resources && b.plan.resources.length > 0 ? (
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Plan</p>
                    <div className="space-y-1 rounded-lg border border-border/60 bg-muted/20 px-3 py-2">
                      {b.plan.resources.map((r) => (
                        <p key={r.name} className="text-xs text-muted-foreground"><span className="font-medium text-foreground">{r.name}</span> — {r.endpoints.map((e) => `${e.method} ${e.path}`).join(" · ")}</p>
                      ))}
                    </div>
                  </div>
                ) : b.plan?.endpoints && b.plan.endpoints.length > 0 ? (
                  <p className="text-xs text-muted-foreground">API: {b.plan.endpoints.map((e) => `${e.method} ${e.path}`).join(" · ")}</p>
                ) : null}

                {b.envVarKeys && b.envVarKeys.length > 0 && (
                  <p className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">Variables:
                    {b.envVarKeys.map((k) => <span key={k} className="rounded-full border border-border bg-muted/30 px-2 py-0.5 font-mono text-[11px]">{k}</span>)}
                  </p>
                )}

                <BuildConsole build={b} active={active} />

                {(b.testResults || b.liveCheck) && (
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Verification — endpoint tests + live check</p>
                )}
                {b.testResults && (
                  <div className="space-y-1.5">
                    <p className="flex flex-wrap items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Endpoint tests
                      <span className={`rounded-full border px-2 py-0.5 font-mono text-[10px] normal-case tracking-normal ${b.testResults.ok ? "border-accent/30 bg-accent/10 text-accent" : "border-destructive/30 bg-destructive/10 text-destructive"}`}>
                        {b.testResults.results.filter((r) => r.ok).length}/{b.testResults.results.length} passed
                      </span>
                    </p>
                    <CheckList results={b.testResults.results} />
                  </div>
                )}

                {b.liveCheck && (
                  <div className="space-y-1.5">
                    <p className="flex flex-wrap items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                      Live check
                      <span className={`rounded-full border px-2 py-0.5 font-mono text-[10px] normal-case tracking-normal ${b.liveCheck.ok ? "border-accent/30 bg-accent/10 text-accent" : "border-destructive/30 bg-destructive/10 text-destructive"}`}>
                        {b.liveCheck.ok ? "passed" : "problems found"}
                      </span>
                    </p>
                    {b.liveCheck.checks && b.liveCheck.checks.length > 0 && <CheckList results={b.liveCheck.checks} />}
                    <p className="text-xs text-muted-foreground">Browser: {b.liveCheck.browser.available ? b.liveCheck.browser.detail : "browser runtime unavailable (HTTP + API checks still ran)"}</p>
                    {b.liveCheck.browser?.flow?.attempted && <p className={`text-xs ${b.liveCheck.browser.flow.ok ? "text-muted-foreground" : "text-destructive"}`}><span className="font-medium">Interaction:</span> {b.liveCheck.browser.flow.detail}</p>}
                    {b.liveCheck.browser?.vision && b.liveCheck.browser.vision.ok !== null && <p className={`text-xs ${b.liveCheck.browser.vision.ok ? "text-muted-foreground" : "text-destructive"}`}><span className="font-medium">Vision:</span> {b.liveCheck.browser.vision.detail}</p>}
                    {b.liveCheck.browser?.screenshot && (
                      <a href={b.publicUrl || undefined} target="_blank" rel="noreferrer" className="block max-w-md">
                        <img src={b.liveCheck.browser.screenshot} alt="Screenshot of the live app taken by Agent Bera's browser check" className="w-full rounded-md border border-border" />
                      </a>
                    )}
                  </div>
                )}

                {(b.publicUrl || b.repoUrl) && (
                  <p className="text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">Publish — GitHub + deploy + live URL</p>
                )}
                {(b.publicUrl || b.repoUrl) && (
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-border pt-3 text-sm">
                    {b.publicUrl && (
                      <a className="flex min-w-0 items-center gap-2 text-primary hover:underline" href={b.publicUrl} target="_blank" rel="noreferrer">
                        <ExternalLink className="h-4 w-4 shrink-0" />
                        <span className="truncate font-mono text-xs">{b.publicUrl.replace(/^https?:\/\//, "")}</span>
                        {b.status === "live" && <span className="shrink-0 font-sans text-sm font-medium">Visit live site</span>}
                      </a>
                    )}
                    {b.repoUrl && <a className="inline-flex items-center gap-1 text-primary hover:underline" href={b.repoUrl} target="_blank" rel="noreferrer"><Github className="h-3.5 w-3.5" /> View code</a>}
                  </div>
                )}
                <BuildLifecycleActions build={b} onDone={load} />
                {b.status === "live" && !b.parentId && <BuildActions build={b} onDone={load} />}
              </CardContent>
            </Card>
          );
        })}
      </div>
      </div>
      </div>
    </div>
  );
}
