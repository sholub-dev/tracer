import type { IProvider, ProviderStatus, PingResult } from "@tracer-sh/shared";
import type { Db } from "../db/driver.js";
import { providerConfigs } from "../db/schema.js";
import { CONFIG } from "../config.js";

export type ProviderFactory = (config: Record<string, string>) => IProvider | Promise<IProvider>;

export interface ConfigField {
  key: string;
  label: string;
  type: "text" | "password";
  /** Defaults to true. When false, the field can be left empty. */
  required?: boolean;
}

export interface ProviderMeta {
  label: string;
  configFields: ConfigField[];
}

interface FactoryEntry {
  factory: ProviderFactory;
  meta: ProviderMeta;
}

export const isDataSource = (p: IProvider) => ["newrelic", "posthog", "gcp"].includes(p.type);

export class ProviderRegistry {
  private providers = new Map<string, IProvider>();
  private factories = new Map<string, FactoryEntry>();

  registerFactory(type: string, factory: ProviderFactory, meta: ProviderMeta): void {
    this.factories.set(type, { factory, meta });
  }

  getRegisteredTypes(): Array<{ type: string } & ProviderMeta> {
    return Array.from(this.factories.entries()).map(([type, entry]) => ({
      type,
      ...entry.meta,
    }));
  }

  async createFromFactory(type: string, config: Record<string, string>): Promise<IProvider> {
    const entry = this.factories.get(type);
    if (!entry) throw new Error(`No factory registered for provider type: ${type}`);
    return entry.factory(config);
  }

  /** A provider already registered under the type is disposed, so its subprocess or timers do not leak. */
  register(provider: IProvider): void {
    const previous = this.providers.get(provider.type);
    this.lastReconnectAt.delete(provider.type);
    this.providers.set(provider.type, provider);
    if (previous && previous !== provider) void previous.dispose().catch(() => {});
  }

  async unregister(type: string): Promise<void> {
    const provider = this.providers.get(type);
    if (provider) {
      await provider.dispose();
      this.providers.delete(type);
    }
  }

  getProvider(type: string): IProvider | undefined {
    return this.providers.get(type);
  }

  getAllProviders(): IProvider[] {
    return Array.from(this.providers.values());
  }

  getStatus(): ProviderStatus[] {
    return this.getAllProviders().map((p) => ({
      type: p.type,
      connected: p.connected,
      lastChecked: p.lastChecked,
    }));
  }

  private pending = new WeakMap<IProvider, Promise<void>>();
  private checks = new WeakMap<IProvider, { result: Promise<PingResult>; until: number }>();

  async initialize(provider: IProvider) {
    const ready = provider.initialize();
    this.pending.set(provider, ready);
    try {
      await ready;
    } finally {
      this.pending.delete(provider);
    }
  }

  ping(provider: IProvider, fresh = false): Promise<PingResult> {
    const prior = this.checks.get(provider);
    if (prior && (prior.until === Infinity || !fresh && prior.until > Date.now())) return prior.result;
    const warming = this.pending.get(provider);
    const result = (warming ? warming.then(() => ({ ok: provider.connected })) : provider.ping())
      .catch(error => ({ ok: false, error: error instanceof Error ? error.message : "Check failed" }))
      .finally(() => { check.until = Date.now() + 3000; });
    const check = { result, until: Infinity };
    this.checks.set(provider, check);
    return check.result;
  }

  private lastReconnectAt = new Map<string, number>();

  /** Pings each provider that is not connected, at most once per cooldown. A failed ping does not throw. */
  async reconnectDisconnected(type?: string, anyReady = false): Promise<void> {
    const now = Date.now();
    const due = this.getAllProviders().filter((p) => {
      if ((type && p.type !== type) || (anyReady && !isDataSource(p))) return false;
      if ((p.connected && !p.idle) || now - (this.lastReconnectAt.get(p.type) ?? -Infinity) < CONFIG.providerReconnectCooldownMs) return false;
      this.lastReconnectAt.set(p.type, now);
      return true;
    });
    if (!due.length) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, CONFIG.providerReconnectWaitMs); });
    const checks = due.map((p) => this.ping(p));
    const pings = anyReady ? this.firstReady(checks) : Promise.all(checks);
    await Promise.race([pings, limit]).finally(() => clearTimeout(timer));
  }

  /** Replaces every configured provider with a fresh one from the stored settings, e.g. after a sync changed them. */
  reloadFromDb(db: Db): Promise<void> {
    return this.load(db, true);
  }

  initializeFromDb(db: Db): Promise<void> {
    return this.load(db, false);
  }

  /**
   * Resolves when the stored providers are registered and their first connection checks ended.
   * A status read before that reports a provider that is still loading as not connected.
   * The wait has a limit, so a check that does not end cannot block the readers.
   */
  private async firstReady(checks: Promise<unknown>[]) {
    const ready = () => this.getAllProviders().some(p => isDataSource(p) && p.connected && !p.idle);
    if (ready()) return;
    await Promise.any(checks.map(async check => {
      await check;
      if (!ready()) throw new Error("No connection");
    })).catch(() => {});
  }

  whenLoaded(type?: string, anyReady = false): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, CONFIG.providerLoadWaitMs); });
    const wait = type || anyReady ? this.registered.then(async () => {
      const selected = type ? this.getProvider(type) : undefined;
      if (type) return selected && this.pending.get(selected)?.catch(() => {});
      await this.firstReady(this.getAllProviders().filter(isDataSource).map(p => this.pending.get(p) ?? Promise.resolve()));
    }) : this.loading;
    return Promise.race([wait, limit]).finally(() => clearTimeout(timer));
  }

  registered: Promise<void> = Promise.resolve();
  private loading: Promise<void> = Promise.resolve();

  private load(db: Db, replace: boolean): Promise<void> {
    const added = this.registerFromDb(db, replace);
    const done = added.then(async (providers) => {
      // In parallel: a slow source does not delay the others.
      await Promise.all(providers.map((provider) => this.initialize(provider).catch(() => {
        console.warn(`DB provider "${provider.type}" failed to initialize, but was registered.`);
      })));
    });
    this.registered = added.then(() => {}, () => {});
    this.loading = done.catch(() => {});
    return done;
  }

  private async registerFromDb(db: Db, replace: boolean): Promise<IProvider[]> {
    if (replace) {
      for (const provider of this.getAllProviders()) {
        if (this.factories.has(provider.type)) await this.unregister(provider.type);
      }
    }
    const rows = await db.select().from(providerConfigs).all();
    const added: IProvider[] = [];
    const created = await Promise.all(rows.map(async (row) => {
      if (this.providers.has(row.type)) return;

      let config: Record<string, string>;
      try {
        config = JSON.parse(row.config) as Record<string, string>;
      } catch {
        console.warn(`[registry] Corrupted config for provider "${row.type}", skipping`);
        return;
      }

      const entry = this.factories.get(row.type);
      try { return await entry?.factory(config); }
      catch { console.warn(`[registry] Could not load provider "${row.type}"`); }
    }));
    for (const provider of created) {
      if (!provider || this.providers.has(provider.type)) continue;
      this.register(provider);
      added.push(provider);
    }
    return added;
  }
}
