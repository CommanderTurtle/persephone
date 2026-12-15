import { HANG_DEADLINE_MS } from "../../gateway/test/test-support.ts";
import { expect, test } from "bun:test";
import { admitted, config, type Board } from "../src/config.ts";
import type { Message } from "../src/platform.ts";
import { discussions } from "../src/platforms/discussions.ts";

const token = "SYNTHETIC_DISCUSSION_CREDENTIAL";
const profile = {
  kind: "discussions",
  id: "board",
  tree: process.cwd(),
  repo: "Acme/widget",
  login: "helper",
  tokenEnv: "PERSEPHONE_DISCUSSIONS_TOKEN",
  reply: true,
};
const board = config.parse({ profiles: [profile] }).profiles[0] as Board;
const viewer = { login: "Helper" };

test("the documented Discussions entry parses without a live account", async () => {
  const guide = await Bun.file(new URL("../DISCUSSIONS.md", import.meta.url)).text();
  const example = JSON.parse(guide.match(/```json\s+([\s\S]*?)```/)![1]!);
  const [entry] = config.parse({ profiles: [{ ...example, tree: process.cwd() }] }).profiles;
  if (entry?.kind !== "discussions") throw new Error("Incorrect profile");
  expect(discussions(entry, () => token).listen).toBeFunction();
});

const repo = { id: "R1", nameWithOwner: profile.repo };
const destination = { id: "D1", closed: false, locked: false };
const old = "2020-01-01T00:00:00Z";
const page = (nodes: unknown[], endCursor?: string) => ({
  pageInfo: { hasNextPage: !!endCursor, endCursor: endCursor ?? null },
  nodes,
});
const post = (id: string, body: string, lag = 0) => {
  const date = new Date(Date.now() + lag).toISOString();
  return { id, author: { __typename: "User", login: "octocat" }, body, createdAt: date, updatedAt: date };
};

type Call = { query: string; variables: Record<string, unknown> };

function harness(answer: (operation: string, vars: Call["variables"]) => object, p = board) {
  const calls: Call[] = [];
  const headers: Headers[] = [];
  const endpoints = new Set<string>();
  const factory = discussions(
    p,
    (key) => (key === profile.tokenEnv ? token : ""),
    async (url, init) => {
      headers.push(new Headers(init.headers));
      endpoints.add([init.method, url.href, init.redirect].join(" "));
      const call: Call = JSON.parse(String(init.body));
      calls.push(call);
      return Response.json(answer(call.query.split(/[ (]/)[1]!, call.variables));
    },
  );
  return { factory, calls, headers, endpoints };
}

test("Discussions paginates all three levels, orders fresh mentions, and threads the sole mutation", async () => {
  const answer = (operation: string, vars: Call["variables"]) => {
    if (operation === "Topics") {
      const topic = { ...post("D1", "@helper old", 8000), ...destination, createdAt: old, number: 1 };
      const other = {
        ...post("D2", "what changed?", 1000),
        ...destination,
        id: "D2",
        title: "@Helper",
        number: 2,
      };
      const discussions = !vars.after
        ? page([topic], "T2")
        : page([other, { ...topic, id: "D3", number: 3, updatedAt: old }], "not-needed");
      return { data: { viewer, repository: { ...repo, discussions } } };
    }
    if (operation === "Comments") {
      const recent = post("C2", "@helper thanks", 3000);
      const comments =
        vars.number === 2
          ? page([])
          : vars.after
            ? page([{ ...recent, replies: page([]) }])
            : page(
                [
                  {
                    ...post("C1", "@helper earlier"),
                    createdAt: old,
                    replies: page([{ ...post("P1", "@helper even earlier"), createdAt: old }], "P2"),
                  },
                ],
                "C2",
              );
      return {
        data: { repository: { ...repo, discussion: { ...destination, id: "D" + vars.number, comments } } },
      };
    }
    if (operation === "Replies")
      return {
        data: {
          node: {
            id: "C1",
            discussion: { ...destination, repository: repo },
            replies: page([
              post("a", "person@helper test"),
              post("b", "@helper-too test"),
              post("c", "@helper/team test"),
              { ...post("d", "@helper self"), author: { __typename: "User", login: "HELPER" } },
              { ...post("e", "@helper bot"), author: { __typename: "Bot", login: "robot" } },
              { ...post("f", "@helper edited"), lastEditedAt: old },
              { ...post("g", "@helper hidden"), isMinimized: true },
              post("P2", "@helper please explain", 6000),
            ]),
          },
        },
      };
    if (operation === "Destination")
      return {
        data: {
          viewer,
          repository: {
            ...repo,
            discussion: { ...destination, id: "D" + vars.number },
          },
        },
      };
    return { data: { addDiscussionComment: { comment: { id: "answer" } } } };
  };
  const { factory, calls, endpoints, headers } = harness(answer);
  const messages: Message[] = [];
  const stop = new AbortController();
  await factory.listen(
    async (message) => {
      messages.push(message);
      if (message.id === "P2") stop.abort();
    },
    AbortSignal.any([stop.signal, AbortSignal.timeout(HANG_DEADLINE_MS)]),
  );
  expect(messages.map((m) => [m.id, m.thread, m.text])).toEqual([
    ["D2", "D2", "what changed?"],
    ["C2", "C2", "thanks"],
    ["P2", "C1", "please explain"],
  ]);
  expect(messages.every((m) => admitted(board, m))).toBeTrue();
  expect(calls[0]!.query).toContain("orderBy: {field: UPDATED_AT, direction: DESC}");
  expect(calls.map((c) => c.variables)).toEqual([
    { owner: "Acme", name: "widget", after: null },
    { owner: "Acme", name: "widget", number: 1, after: null },
    { id: "C1", after: "P2" },
    { owner: "Acme", name: "widget", number: 1, after: "C2" },
    { owner: "Acme", name: "widget", after: "T2" },
    { owner: "Acme", name: "widget", number: 2, after: null },
  ]);
  for (const m of messages) await factory.send(m, "hi @world", AbortSignal.timeout(HANG_DEADLINE_MS));
  await factory.send(messages[2]!, "part two", AbortSignal.timeout(HANG_DEADLINE_MS));
  const writes = calls.filter((c) => c.query.startsWith("mutation"));
  expect(writes.every((c) => c.query.includes("addDiscussionComment(input: $input)"))).toBeTrue();
  expect(writes.map((c) => c.variables.input)).toEqual([
    { discussionId: "D2", body: "hi &#64;world" },
    { discussionId: "D1", replyToId: "C2", body: "hi &#64;world" },
    { discussionId: "D1", replyToId: "C1", body: "hi &#64;world" },
    { discussionId: "D1", replyToId: "C1", body: "part two" },
  ]);
  expect([...endpoints]).toEqual(["POST https://api.github.com/graphql error"]);
  expect(headers.every((h) => h.get("authorization") === "Bearer " + token)).toBeTrue();
});

test("Discussions rejects untrusted targets, changed identities and partial GraphQL errors", async () => {
  const topic = { ...post("D1", "@helper question", 1000), ...destination, number: 1 };
  const data = {
    viewer,
    repository: {
      ...repo,
      discussions: page([topic]),
      discussion: { ...destination, comments: page([]) },
    },
  };
  let response: object = { data };
  const { factory, calls } = harness(() => response);
  const stop = new AbortController();
  const messages: Message[] = [];
  await factory.listen(
    async (message) => {
      messages.push(message);
      stop.abort();
    },
    AbortSignal.any([stop.signal, AbortSignal.timeout(HANG_DEADLINE_MS)]),
  );
  const original = messages[0]!;
  expect(original.id).toBe("D1");
  const send = (message: Message) => factory.send(message, "response", AbortSignal.timeout(HANG_DEADLINE_MS));
  await expect(send({ ...original })).rejects.toThrow("Discussion request rejected");
  await expect(send({ ...original, room: "other/private" })).rejects.toThrow("Discussion request rejected");
  expect(calls.length).toBe(2);
  for (const invalid of [
    { data: { ...data, viewer: { login: "other" } } },
    { data: { ...data, repository: { ...data.repository, nameWithOwner: "other/private" } } },
    { data: { ...data, repository: { ...data.repository, id: "R2" } } },
    { data: { ...data, repository: { ...repo, discussion: { ...destination, id: "D2" } } } },
    { data: { ...data, repository: { ...repo, discussion: { ...destination, locked: true } } } },
    { data, errors: [{ message: token }] },
  ]) {
    response = invalid;
    await expect(send(original)).rejects.toThrow(new Error("Discussion request rejected"));
  }
  expect(calls.some((c) => c.query.startsWith("mutation"))).toBeFalse();
});

test("Discussions refuses incomplete opt-in, unlisted senders, and non-matching viewers", async () => {
  expect(() => config.parse({ profiles: [{ ...profile, reply: false }] })).toThrow();
  expect(() => discussions({ ...board, repo: "x/y/z" }, () => token)).toThrow();
  expect(() => discussions({ ...board, tokenEnv: "not-a-name" }, () => token)).toThrow();
  const root = { ...post("D1", "@helper help", 1000), ...destination, number: 1 };
  const repository = {
    ...repo,
    discussions: page([root]),
    discussion: { ...destination, comments: page([]) },
  };
  const requests = [
    harness(() => ({ data: { viewer: { login: "different" }, repository } })),
    harness(() => ({ data: { viewer, repository } }), { ...board, allow: ["different"] }),
  ];
  const messages: Message[] = [];
  // hang-deadline: behavior-under-test -- stop during first polling interval before any retry
  const firstPoll = AbortSignal.timeout(100);
  await Promise.all(
    requests.map(({ factory }) =>
      factory.listen(async (message) => {
        messages.push(message);
      }, firstPoll),
    ),
  );
  expect(messages).toEqual([]);
  expect(requests.map(({ calls }) => calls.length)).toEqual([1, 2]);
});

test("Discussions propagates cancellation to the active read", async () => {
  const stop = new AbortController();
  let cancelled = false;
  const client = discussions(
    board,
    () => token,
    async (_, init) => {
      stop.abort();
      cancelled = !!init.signal?.aborted;
      throw new Error(token);
    },
  );
  await client.listen(async () => {}, stop.signal);
  expect(cancelled).toBeTrue();
});
