export type NewMemory = {
  /** Optional stable, scope-unique application key. Named entries may be cleared. */
  key?: string;
  summary: string;
  content: string;
  alwaysInclude?: boolean;
};

export type MemoryEntry = NewMemory & {
  id: string;
  revision: number;
  alwaysInclude: boolean;
  updated_at: number;
};

export type MemorySnapshot = {
  initialized: boolean;
  revision: number;
  entries: MemoryEntry[];
};

export type MemoryChanges = Partial<Pick<NewMemory, "summary" | "content" | "alwaysInclude">>;

/** All mutations return a consistent view of the session's memory scope. */
export class SessionMemory {
  constructor(private readonly send: (command: object) => Promise<MemorySnapshot>) {}

  list(): Promise<MemorySnapshot> {
    return this.send({ action: "list" });
  }

  async read(id: string): Promise<MemoryEntry | undefined> {
    return (await this.list()).entries.find(entry => entry.id === id);
  }

  /** Atomically seed the scope once, even if several sessions start together. */
  initialize(entries: NewMemory[]): Promise<MemorySnapshot> {
    return this.send({ action: "initialize", entries });
  }

  create(entry: NewMemory): Promise<MemorySnapshot> {
    return this.send({ action: "create", entry });
  }

  update(id: string, expectedRevision: number, changes: MemoryChanges): Promise<MemorySnapshot> {
    return this.send({ ...changes, action: "update", id, expectedRevision });
  }

  clear(id: string, expectedRevision: number): Promise<MemorySnapshot> {
    return this.update(id, expectedRevision, { content: "", alwaysInclude: false });
  }

  delete(id: string, expectedRevision: number): Promise<MemorySnapshot> {
    return this.send({ action: "delete", id, expectedRevision });
  }
}
