import type { AgentInputItem } from "@openai/agents";

// Dialogue memory: the last few Q/A items per chat, for follow-up questions.
// Least recently used chats are dropped beyond `chats`.
export class ChatMemory {
  private items = new Map<string, AgentInputItem[]>();

  constructor(private exchanges = 4, private chats = 500) {}

  get(chatId: string): AgentInputItem[] {
    return this.items.get(chatId) ?? [];
  }

  set(chatId: string, history: AgentInputItem[]) {
    this.items.delete(chatId); // re-insert: Map order = recency
    this.items.set(chatId, history.slice(-this.exchanges * 2));
    if (this.items.size > this.chats) this.items.delete(this.items.keys().next().value!);
  }
}

// Runs tasks of one chat one after another (each question sees the previous answer); chats run in parallel.
export class ChatQueue {
  private tails = new Map<string, Promise<unknown>>();

  run<T>(chatId: string, task: () => Promise<T>): Promise<T> {
    const next = (this.tails.get(chatId) ?? Promise.resolve()).catch(() => {}).then(task);
    this.tails.set(chatId, next);
    void next.finally(() => { if (this.tails.get(chatId) === next) this.tails.delete(chatId); }).catch(() => {});
    return next;
  }
}
