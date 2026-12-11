// Live event stream for Agent Bera builds — the in-process bus behind
// GET /agent-bera/builds/:id/events (SSE).
//
// Why in-process: this process is the only writer on a BeraHost host
// (one API deployment owns its builds), so a local bus is correct and
// adds no infrastructure. A build's events are also kept in a small
// ring buffer (last 200 per build) so a reconnecting client can resume
// from its last event id instead of re-polling: the server replays
// buffered events with id > lastEventId, then streams live ones.
//
// Event ids are per-build sequence numbers (1, 2, 3, …) — stable across
// reconnects for the life of the process. A restart clears the buffer;
// clients then resume from the persisted activity log instead
// (GET /agent-bera/builds/:id/activity), which is the durable record.
//
// Event envelope (every event on the stream):
//   { id: <per-build seq>, buildId, type, at: <ISO timestamp>, data: {...} }
// Types: status | plan | command.started | command.finished | file.read |
// file.written | test.result | build.result | error | publish | deploy |
// live | activity (fallback for kinds with no dedicated type).
// Data shapes are documented in lib/api-spec/openapi.yaml
// (AgentBuildEvent) and mirror the activity rows exactly — the stream
// and the timeline can never disagree, because recording a step
// publishes its event (lib/agentBuildActivity.ts).
export interface BuildStreamEvent {
  id: number;
  buildId: number;
  type: string;
  at: string;
  data: Record<string, unknown>;
}

const MAX_BUFFERED_PER_BUILD = 200;

const buffers = new Map<number, BuildStreamEvent[]>();
const listeners = new Map<number, Set<(event: BuildStreamEvent) => void>>();

/** Publish one event to a build's stream + ring buffer. Never throws. */
export function publishBuildEvent(buildId: number, event: { type: string; data?: Record<string, unknown> }): BuildStreamEvent | null {
  try {
    const buffer = buffers.get(buildId) ?? [];
    const id = (buffer.length ? buffer[buffer.length - 1]!.id : 0) + 1;
    const full: BuildStreamEvent = {
      id,
      buildId,
      type: event.type,
      at: new Date().toISOString(),
      data: event.data ?? {},
    };
    buffer.push(full);
    while (buffer.length > MAX_BUFFERED_PER_BUILD) buffer.shift();
    buffers.set(buildId, buffer);
    const subs = listeners.get(buildId);
    if (subs) for (const fn of [...subs]) { try { fn(full); } catch { /* one bad listener must not break the stream */ } }
    return full;
  } catch {
    return null;
  }
}

/** Replay buffer for reconnect-resume: events with id > lastEventId. */
export function replayBuildEvents(buildId: number, lastEventId: number): BuildStreamEvent[] {
  const buffer = buffers.get(buildId) ?? [];
  if (!Number.isFinite(lastEventId) || lastEventId <= 0) return [...buffer];
  return buffer.filter((e) => e.id > lastEventId);
}

/** Subscribe to live events for a build. Returns an unsubscribe fn. */
export function subscribeBuildEvents(buildId: number, fn: (event: BuildStreamEvent) => void): () => void {
  let set = listeners.get(buildId);
  if (!set) {
    set = new Set();
    listeners.set(buildId, set);
  }
  set.add(fn);
  return () => {
    const s = listeners.get(buildId);
    if (!s) return;
    s.delete(fn);
    if (!s.size) listeners.delete(buildId);
  };
}

/** Test/ops introspection: how many builds currently hold listeners. */
export function activeBuildStreamCount(): number {
  return listeners.size;
}
