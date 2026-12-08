import { HttpClient, type FetchLike } from './http.js';

// GoHighLevel API v2 client (https://services.leadconnectorhq.com), private integration token.
// Rate limiting is injected via `beforeRequest` (ghl-sync's token bucket, CLAUDE.md rule 9);
// a 429 is retried here honouring Retry-After, then left to the job's backoff.

export const GHL_API_VERSION = '2021-07-28';

export type CustomFieldValue = string | number | boolean | null;

export interface GhlPipeline {
  id: string;
  name: string;
  stages: { id: string; name: string }[];
}

export interface GhlClientOptions {
  baseUrl: string;
  locationId: string;
  /** Returns the current access token (private integration token today, OAuth later). */
  token: () => string | Promise<string>;
  /** Called before every request, e.g. a token bucket's `take()`. */
  beforeRequest?: () => Promise<void>;
  timeoutMs?: number;
  max429Retries?: number;
  fetch?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export interface UpsertContactInput {
  email: string;
  name?: string;
  phone?: string | null;
  tags?: string[];
}

type Opts = { signal?: AbortSignal };

export class GhlClient {
  private readonly http: HttpClient;
  readonly locationId: string;

  constructor(options: GhlClientOptions) {
    this.locationId = options.locationId;
    this.http = new HttpClient({
      service: 'ghl',
      baseUrl: options.baseUrl,
      headers: async () => ({ Authorization: `Bearer ${await options.token()}`, Version: GHL_API_VERSION }),
      beforeRequest: options.beforeRequest,
      timeoutMs: options.timeoutMs,
      max429Retries: options.max429Retries,
      fetch: options.fetch,
      sleep: options.sleep,
    });
  }

  /**
   * `POST /contacts/upsert`: create or update by email (GHL applies the location's duplicate rules).
   * Idempotent, so safe to call again on a job retry.
   */
  async upsertContact(input: UpsertContactInput, opts: Opts = {}): Promise<{ id: string; isNew: boolean }> {
    const body: Record<string, unknown> = { locationId: this.locationId, email: input.email };
    if (input.name) body.name = input.name;
    if (input.phone) body.phone = input.phone;
    if (input.tags?.length) body.tags = input.tags;
    const res = await this.http.request<{ new?: boolean; contact: { id: string } }>('POST', '/contacts/upsert', {
      body,
      signal: opts.signal,
    });
    return { id: res.contact.id, isNew: Boolean(res.new) };
  }

  /** `POST /contacts/:id/tags`. Adding an existing tag is a no-op in GHL. */
  async addTags(contactId: string, tags: string[], opts: Opts = {}): Promise<void> {
    if (!tags.length) return;
    await this.http.request('POST', `/contacts/${encodeURIComponent(contactId)}/tags`, { body: { tags }, signal: opts.signal });
  }

  /** `DELETE /contacts/:id/tags`. Removing a missing tag is a no-op in GHL. */
  async removeTags(contactId: string, tags: string[], opts: Opts = {}): Promise<void> {
    if (!tags.length) return;
    await this.http.request('DELETE', `/contacts/${encodeURIComponent(contactId)}/tags`, { body: { tags }, signal: opts.signal });
  }

  /**
   * `PUT /contacts/:id` with `customFields`, keyed by the custom field's key.
   * ASSUMPTION: GHL v2 accepts `{ key, field_value }` (key without the `contact.` prefix). If the
   * location's fields must be addressed by id instead, resolve ids via `GET /locations/:id/customFields`.
   */
  async updateCustomFields(contactId: string, fields: Record<string, CustomFieldValue>, opts: Opts = {}): Promise<void> {
    const customFields = Object.entries(fields).map(([key, value]) => ({
      key: key.replace(/^contact\./, ''),
      field_value: value ?? '',
    }));
    if (!customFields.length) return;
    await this.http.request('PUT', `/contacts/${encodeURIComponent(contactId)}`, {
      body: { customFields },
      signal: opts.signal,
    });
  }

  /** `GET /opportunities/pipelines?locationId=`. */
  async getPipelines(opts: Opts = {}): Promise<GhlPipeline[]> {
    const res = await this.http.request<{ pipelines: GhlPipeline[] }>('GET', '/opportunities/pipelines', {
      query: { locationId: this.locationId },
      signal: opts.signal,
    });
    return res.pipelines ?? [];
  }

  /**
   * `POST /opportunities/upsert`: one opportunity per contact per pipeline, moved to `stageId`.
   * Idempotent: repeating it leaves the opportunity in the same stage.
   */
  async upsertOpportunity(
    input: { pipelineId: string; stageId: string; contactId: string; name: string },
    opts: Opts = {},
  ): Promise<{ id: string }> {
    const res = await this.http.request<{ opportunity: { id: string } }>('POST', '/opportunities/upsert', {
      body: {
        locationId: this.locationId,
        pipelineId: input.pipelineId,
        pipelineStageId: input.stageId,
        contactId: input.contactId,
        name: input.name,
        status: 'open',
      },
      signal: opts.signal,
    });
    return { id: res.opportunity.id };
  }
}
