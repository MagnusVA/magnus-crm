import { timeoutSignal } from "../lib/timeoutSignal";

export type MessagesCallResult =
  | {
      kind: "ok";
      text: string;
      id?: string;
      inputTokens?: number;
      outputTokens?: number;
      costUsd?: number;
    }
  // `unknownCost`: the request may have reached the model (it timed out, or
  // its answer couldn't be read), so a caller that budgets keeps its hold.
  | { kind: "busy"; status: number; retryAfterSeconds?: number; unknownCost?: true }
  | { kind: "rejected"; status: number }
  | { kind: "refused"; costUsd?: number }
  | { kind: "format_changed"; costUsd?: number };

export function buildMessagesRequest(a: {
  model: string;
  system: string;
  user: string;
  schema: Record<string, unknown>;
  maxTokens: number;
  effort: "low" | "medium" | "high";
}): Record<string, unknown> {
  return {
    model: a.model,
    system: a.system,
    messages: [{ role: "user", content: a.user }],
    max_tokens: a.maxTokens,
    output_config: {
      effort: a.effort,
      format: { type: "json_schema", schema: a.schema },
    },
    provider: { zdr: true, data_collection: "deny", require_parameters: true },
  };
}

export function buildResponsesRequest(a: {
  model: string;
  system: string;
  user: string;
  schema: Record<string, unknown>;
  schemaName: string;
  maxOutputTokens: number;
  effort: "low" | "medium" | "high";
}): Record<string, unknown> {
  return {
    model: a.model,
    instructions: a.system,
    input: [{ role: "user", content: a.user }],
    max_output_tokens: a.maxOutputTokens,
    reasoning: { effort: a.effort },
    text: {
      format: {
        type: "json_schema",
        name: a.schemaName,
        schema: a.schema,
        strict: true,
      },
    },
    store: false,
    provider: { zdr: true, data_collection: "deny", require_parameters: true },
  };
}

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const number = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;

/** A fetch stopped by its timeout: the request was sent, and may have been answered and billed. */
export const timedOut = (error: unknown) =>
  error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");

async function callGateway(
  endpoint: "messages" | "responses",
  request: Record<string, unknown>,
  getToken: () => Promise<string>,
  fetchImpl: typeof fetch,
  timeoutMs?: number,
): Promise<
  | { kind: "ok"; body: Record<string, unknown> }
  | Extract<MessagesCallResult, { kind: "busy" | "rejected" | "format_changed" }>
> {
  let response: Response;
  try {
    response = await fetchImpl(`https://ai-gateway.convex.dev/v1/${endpoint}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${await getToken()}`,
      },
      body: JSON.stringify(request),
      ...(timeoutMs ? { signal: timeoutSignal(timeoutMs) } : {}),
    });
  } catch (error) {
    return { kind: "busy", status: 0, ...(timedOut(error) ? { unknownCost: true as const } : {}) };
  }
  if ([429, 502, 503, 529].includes(response.status)) {
    const header = response.headers.get("retry-after");
    const seconds = header === null ? undefined : Number(header);
    return {
      kind: "busy",
      status: response.status,
      ...(seconds !== undefined && Number.isFinite(seconds) && seconds >= 0
        ? { retryAfterSeconds: seconds }
        : {}),
    };
  }
  if (response.status !== 200)
    return { kind: "rejected", status: response.status };
  let text: string;
  try {
    text = await response.text();
  } catch {
    return { kind: "busy", status: response.status, unknownCost: true };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { kind: "format_changed" };
  }
  if (!object(body)) return { kind: "format_changed" };
  return { kind: "ok", body };
}

export async function callMessages(
  request: Record<string, unknown>,
  getToken: () => Promise<string>,
  fetchImpl: typeof fetch = fetch,
  timeoutMs?: number,
): Promise<MessagesCallResult> {
  const result = await callGateway("messages", request, getToken, fetchImpl, timeoutMs);
  if (result.kind !== "ok") return result;
  const { body } = result;
  const usage = object(body.usage) ? body.usage : {};
  const costUsd = number(usage.cost);
  if (body.stop_reason === "refusal") return { kind: "refused", costUsd };
  const block = Array.isArray(body.content)
    ? body.content.find(
        (block) =>
          object(block) &&
          block.type === "text" &&
          typeof block.text === "string" &&
          block.text.trim(),
      )
    : undefined;
  if (!object(block) || typeof block.text !== "string")
    return { kind: "format_changed", costUsd };
  return {
    kind: "ok",
    text: block.text,
    id: typeof body.id === "string" ? body.id : undefined,
    inputTokens: number(usage.input_tokens),
    outputTokens: number(usage.output_tokens),
    costUsd,
  };
}

export async function callResponses(
  request: Record<string, unknown>,
  getToken: () => Promise<string>,
  fetchImpl: typeof fetch = fetch,
  timeoutMs?: number,
): Promise<MessagesCallResult> {
  const result = await callGateway("responses", request, getToken, fetchImpl, timeoutMs);
  if (result.kind !== "ok") return result;
  const { body } = result;
  const usage = object(body.usage) ? body.usage : {};
  const costUsd = number(usage.cost);
  if (body.status === "incomplete" || !Array.isArray(body.output))
    return { kind: "format_changed", costUsd };

  const textParts: string[] = [];
  for (const item of body.output) {
    if (!object(item) || item.type !== "message" || !Array.isArray(item.content))
      continue;
    for (const part of item.content) {
      if (!object(part)) continue;
      if (part.type === "refusal") return { kind: "refused", costUsd };
      if (part.type === "output_text" && typeof part.text === "string")
        textParts.push(part.text);
    }
  }
  const text = textParts.join("");
  if (!text.trim()) return { kind: "format_changed", costUsd };
  return {
    kind: "ok",
    text,
    id: typeof body.id === "string" ? body.id : undefined,
    inputTokens: number(usage.input_tokens),
    outputTokens: number(usage.output_tokens),
    costUsd,
  };
}

const modelRates = new Map<string, readonly [number, number]>([
  ["anthropic/claude-sonnet-5.5", [2, 10]],
  // GPT-6.2 Sol standard rates: https://openrouter.ai/openai/gpt-6.2-sol
  ["openai/gpt-6.2-sol", [2, 10]],
]);

export function maxCostMicroUsd(
  model: string,
  estimatedInputTokens: number,
  maxOutputTokens: number,
): number {
  const [input, output] = modelRates.get(model) ?? [4, 20];
  return Math.ceil(
    Math.max(0, estimatedInputTokens) * input +
      Math.max(0, maxOutputTokens) * output,
  );
}
