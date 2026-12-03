import { expect, test, vi } from "vitest";
import {
  callGenericDecisions,
  type DecisionsRequest,
  FormatChangedError,
  parseGenericDecisions,
} from "./jev";

const getToken = async () => "fake-token";
const questions = {
  boundary: { options: ["split", "keep"] },
  firstSegment: { options: ["first_meeting", "second_meeting"] },
} as const;
const request = {
  model: "typesafe/jev-1.13",
  provider: {
    zdr: true,
    data_collection: "deny",
    require_parameters: true,
    max_price: { prompt: "3" },
  },
  state: "Shared recording",
  questions: {
    boundary: {
      type: "choice",
      instructions: "Decide whether to split the recording.",
      criteria: { split: "Two meetings", keep: "One meeting" },
    },
    firstSegment: {
      type: "choice",
      instructions: "Pick the meeting for the first segment.",
      criteria: { first_meeting: "First meeting", second_meeting: "Second meeting" },
    },
  },
} satisfies DecisionsRequest;

const answers = {
  boundary: { choice: "split", confidence: 0.9, probabilities: { split: 0.9, keep: 0.1 } },
  firstSegment: { choice: "first_meeting" },
};
const reply = (body: unknown, status = 200, headers?: Record<string, string>) =>
  vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify(body), { status, headers }));

test("posts generic Jev questions and parses the requested answers with probabilities", async () => {
  const fetch = reply({
    id: "decision1",
    answers: { ...answers, extra: { choice: "ignore" } },
    usage: { input_tokens: 21, output_tokens: 3, cost: 0.0042 },
  });
  expect(await callGenericDecisions(request, questions, getToken, fetch)).toEqual({
    kind: "ok",
    id: "decision1",
    answers,
    inputTokens: 21,
    outputTokens: 3,
    costUsd: 0.0042,
  });
  expect(fetch.mock.calls[0]).toEqual([
    "https://ai-gateway.convex.dev/alpha/decisions",
    {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer fake-token" },
      body: JSON.stringify(request),
    },
  ]);
});

test.each([
  ["unoffered choice", { ...answers, firstSegment: { choice: "unknown_meeting" } }],
  ["missing key", { boundary: answers.boundary }],
])("reports a format change for a generic Jev answer with an %s", async (_case, invalidAnswers) => {
  const body = { answers: invalidAnswers };
  expect(() => parseGenericDecisions(body, questions)).toThrow(FormatChangedError);
  expect(await callGenericDecisions(request, questions, getToken, reply(body))).toEqual({
    kind: "format_changed",
  });
});

test.each([429, 502, 503, 529])("maps Jev %i to busy with retry-after", async (status) => {
  const fetch = reply({}, status, { "Retry-After": "30" });
  expect(await callGenericDecisions(request, questions, getToken, fetch)).toEqual({
    kind: "busy",
    status,
    retryAfterSeconds: 30,
  });
});

test("maps a Jev network failure to busy", async () => {
  const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(new Error("private"));
  expect(await callGenericDecisions(request, questions, getToken, fetchImpl)).toEqual({
    kind: "busy",
    status: 0,
  });
});

test("rejects other non-200 Jev statuses", async () => {
  expect(await callGenericDecisions(request, questions, getToken, reply({}, 400))).toEqual({
    kind: "rejected",
    status: 400,
  });
});
