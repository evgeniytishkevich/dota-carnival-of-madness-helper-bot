import { EventEmitter } from "node:events";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { dirname } from "node:path";

// One event of the live trace. `span` is "main" for the orchestrator, or the tool_use id
// of the Agent call that started a sub-agent, so the page can draw the delegation tree.
export type TraceEvent = {
  id: number;
  ts: number;
  trace: string; // one user message = one trace
  span: string;
  parent?: string;
  agent: string;
  type: string;
  data: Record<string, unknown>;
};

const MAX_LOG_BYTES = 5 * 1024 * 1024;
const LOG_FILES = 3; // trace.jsonl + .1 + .2

export class Trace extends EventEmitter {
  private seq = 0;
  private ring: TraceEvent[] = [];

  constructor(private logPath: string, private capacity = 3000) {
    super();
    mkdirSync(dirname(logPath), { recursive: true });
    this.setMaxListeners(100);
  }

  emitEvent(e: Omit<TraceEvent, "id" | "ts">): TraceEvent {
    const ev: TraceEvent = { id: ++this.seq, ts: Date.now(), ...e };
    this.ring.push(ev);
    if (this.ring.length > this.capacity) this.ring.shift();
    this.append(JSON.stringify(ev) + "\n");
    this.emit("event", ev);
    return ev;
  }

  // The log holds users' questions: keep it bounded. Past MAX_LOG_BYTES the file moves to .1, .1 to .2, ...
  // and the oldest of LOG_FILES is dropped, so at most ~LOG_FILES x 5 MB is ever kept.
  private append(line: string) {
    try {
      if (statSync(this.logPath).size + line.length > MAX_LOG_BYTES) {
        for (let i = LOG_FILES - 1; i >= 1; i--) {
          try { renameSync(i === 1 ? this.logPath : `${this.logPath}.${i - 1}`, `${this.logPath}.${i}`); } catch { /* missing */ }
        }
      }
    } catch { /* no log yet */ }
    appendFileSync(this.logPath, line);
  }

  since(id: number): TraceEvent[] {
    return this.ring.filter((e) => e.id > id);
  }
}
