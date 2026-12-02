const readKeys: ReadonlyMap<string, readonly string[]> = new Map([
  ["snapshot", ["tabId", "scope"]],
  ["read_element", ["tabId", "target", "properties", "expect", "timeoutMs"]],
  ["read_elements", ["tabId", "selector", "limit"]],
]);

type Lane = { tail: Promise<void> };

export class ProgramReadQueue {
  private readonly serial: Lane = { tail: Promise.resolve() };
  private readonly tabs = new Map<number, Lane>();

  constructor(private readonly independentTabs: boolean) {}

  lane(name: string, params: Record<string, unknown>): Lane {
    if (!this.independentTabs) return this.serial;
    const keys = readKeys.get(name);
    const tab = params.tabId;
    if (typeof tab === "number" && Number.isSafeInteger(tab) && tab > 0 && keys && Object.keys(params).every(key => keys.includes(key))) {
      const existing = this.tabs.get(tab);
      if (existing) return existing;
      if (this.tabs.size === 4) this.synchronize();
      const lane = { tail: this.serial.tail };
      this.tabs.set(tab, lane);
      return lane;
    }

    return this.synchronize();
  }

  private synchronize(): Lane {
    this.serial.tail = this.drained();
    this.tabs.clear();
    return this.serial;
  }

  async drained(): Promise<void> {
    const finished = await Promise.allSettled([this.serial.tail, ...Array.from(this.tabs.values(), lane => lane.tail)]);
    for (const job of finished) if (job.status === "rejected") throw job.reason;
  }
}
