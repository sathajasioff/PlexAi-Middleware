import type { GhlClient } from '@plexai-mw/clients';

/**
 * Resolves pipeline stage names (as used in jobs, e.g. "Pending Payment") to GHL stage ids.
 * Pipelines are cached; an unknown name triggers one reload, in case the stage was just added.
 */
export class StageResolver {
  private cache: { at: number; stages: Map<string, string> } | undefined;

  constructor(
    private readonly ghl: Pick<GhlClient, 'getPipelines'>,
    readonly pipelineId: string,
    private readonly ttlMs = 10 * 60_000,
    private readonly now: () => number = Date.now,
  ) {}

  async stageId(name: string, signal?: AbortSignal): Promise<string> {
    const key = name.trim().toLowerCase();
    const fresh = this.cache && this.now() - this.cache.at < this.ttlMs;
    if (!fresh) await this.load(signal);
    let id = this.cache!.stages.get(key);
    if (!id && fresh) {
      await this.load(signal);
      id = this.cache!.stages.get(key);
    }
    if (!id) throw new Error(`GHL stage "${name}" not found in pipeline ${this.pipelineId}`);
    return id;
  }

  private async load(signal?: AbortSignal) {
    const pipelines = await this.ghl.getPipelines({ signal });
    const pipeline = pipelines.find((p) => p.id === this.pipelineId);
    if (!pipeline) throw new Error(`GHL pipeline ${this.pipelineId} not found in this location`);
    this.cache = { at: this.now(), stages: new Map(pipeline.stages.map((s) => [s.name.trim().toLowerCase(), s.id])) };
  }
}
