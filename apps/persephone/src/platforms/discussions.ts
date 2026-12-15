import type { Board } from "../config.ts";
import type { Message, Secret, Transport } from "../platform.ts";
import { credential, identifier, listen, post, record, type Requester } from "./private.ts";

const endpoint = new URL("https://api.github.com/graphql");
const fields = "id createdAt updatedAt lastEditedAt author { __typename login } body";
const comment = fields + " isMinimized deletedAt";
const page = "pageInfo { hasNextPage endCursor }";
const identity = "id nameWithOwner";
const discussion = "id closed locked";
const topics = `query Topics($owner: String!, $name: String!, $after: String) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    ${identity}
    discussions(first: 20, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      ${page} nodes { ${fields} number title closed locked }
    }
  }
}`;
const comments = `query Comments($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    ${identity}
    discussion(number: $number) {
      ${discussion}
      comments(first: 10, after: $after) {
        ${page} nodes { ${comment} replies(first: 1) { ${page} nodes { ${comment} } } }
      }
    }
  }
}`;
const replies = `query Replies($id: ID!, $after: String!) {
  node(id: $id) {
    ... on DiscussionComment {
      id discussion { ${discussion} repository { ${identity} } }
      replies(first: 20, after: $after) { ${page} nodes { ${comment} } }
    }
  }
}`;
const check = `query Destination($owner: String!, $name: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    ${identity} discussion(number: $number) { ${discussion} }
  }
}`;
const reply = `mutation Reply($input: AddDiscussionCommentInput!) {
  addDiscussionComment(input: $input) { comment { id } }
}`;

type Item = Record<string, unknown>;
type Target = { number: number; discussionId: string; replyToId?: string };

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error("Discussion request rejected");
}

async function* pages(load: (after: string | null) => Promise<unknown>) {
  let after: string | null = null;
  const visited = new Set<string>();
  for (;;) {
    const { nodes, pageInfo } = record(await load(after));
    const { hasNextPage, endCursor } = record(pageInfo);
    ensure(Array.isArray(nodes) && nodes.length <= 20 && typeof hasNextPage === "boolean");
    for (const node of nodes) if (node != null) yield record(node);
    if (!hasNextPage) return;
    ensure(identifier(endCursor) && !visited.has(endCursor));
    visited.add(endCursor);
    after = endCursor;
  }
}

function time(value: unknown) {
  const date = typeof value === "string" ? Date.parse(value) : NaN;
  ensure(Number.isFinite(date));
  return date;
}

function open(topic: Item, target: Target) {
  return topic.id === target.discussionId && topic.closed === false && topic.locked === false;
}

export function discussions(p: Board, secret: Secret, request: Requester = fetch): Transport {
  ensure(p.reply === true && /^[\w.-]+\/[\w.-]+$/.test(p.repo) && /^[\w-]+(?:\[bot\])?$/.test(p.login));
  const [owner, name] = p.repo.split("/");
  const token = credential(p.tokenEnv, "PERSEPHONE_DISCUSSIONS_TOKEN", secret);
  const login = p.login.toLowerCase();
  const mention = new RegExp(
    "(^|\\s)@" + login.replace("[bot]", "\\[bot\\]") + "(?=$|\\s|[.,!?:;](?=\\s|$))",
    "i",
  );
  const targets = new WeakMap<Message, Target>();
  let repositoryId: string | undefined;
  async function graphql(query: string, variables: object, signal: AbortSignal) {
    const result = await post(
      endpoint,
      { query, variables },
      signal,
      {
        Authorization: "Bearer " + token,
        "User-Agent": "Persephone",
        Accept: "application/vnd.github+json",
      },
      request,
    );
    ensure(!result.errors && result.data);
    const data = record(result.data);
    if (query === topics || query === check) {
      const viewer = record(data.viewer).login;
      ensure(identifier(viewer) && viewer.toLowerCase() === login);
    }
    return data;
  }
  function repo(value: unknown) {
    const repository = record(value);
    ensure(repository.nameWithOwner === p.repo && identifier(repository.id));
    repositoryId ??= repository.id;
    ensure(repositoryId === repository.id);
    return repository;
  }
  return {
    listen(receive, signal) {
      let since = Date.now();
      return listen(
        signal,
        async () => {
          const started = Date.now();
          const batch = new Map<string, { message: Message; updated: number }>();
          async function flush() {
            for (const { message } of [...batch.values()].sort((a, b) => a.updated - b.updated)) {
              if (signal.aborted) return;
              await receive(message);
            }
            batch.clear();
          }
          async function collect(item: Item, target: Target) {
            signal.throwIfAborted();
            const { id, body, title } = item;
            const { login: sender, __typename } = record(item.author);
            if (
              __typename !== "User" ||
              !identifier(sender) ||
              sender.toLowerCase() === login ||
              !identifier(id) ||
              typeof body !== "string" ||
              item.isMinimized ||
              item.deletedAt ||
              item.lastEditedAt ||
              time(item.createdAt) < since ||
              (p.allow && !p.allow.includes(sender))
            )
              return;
            const raw = typeof title === "string" ? title + "\n\n" + body : body;
            if (!mention.test(raw)) return;
            const text = raw.replace(mention, "$1").trim();
            if (!text || text.length > 24_000) return;
            const message = {
              id,
              room: p.repo,
              sender,
              text,
              thread: target.replyToId ?? target.discussionId,
              direct: false,
              addressed: true,
            };
            targets.set(message, target);
            batch.set(id, { message, updated: time(item.updatedAt) });
            // Bound queued text even during a burst or after a long outage.
            if (batch.size >= 256) await flush();
          }
          const feed = pages(async (after) => {
            const data = await graphql(topics, { owner, name, after }, signal);
            return repo(data.repository).discussions;
          });
          for await (const topic of feed) {
            if (signal.aborted) return;
            if (time(topic.updatedAt) < since) break;
            if (topic.closed !== false || topic.locked !== false) continue;
            const { id: discussionId, number } = topic;
            ensure(identifier(discussionId) && typeof number === "number" && Number.isSafeInteger(number));
            const target = { discussionId, number };
            await collect(topic, target);
            // Only the discussion connection has UPDATED_AT ordering. A brand-new
            // reply can be buried under the very first comment on an old topic.
            const roots = pages(async (after) => {
              const data = await graphql(comments, { owner, name, number, after }, signal);
              const current = record(repo(data.repository).discussion);
              ensure(open(current, target));
              return current.comments;
            });
            for await (const root of roots) {
              const { id } = root;
              if (!identifier(id) || root.deletedAt || root.isMinimized) continue;
              const destination = { ...target, replyToId: id };
              await collect(root, destination);
              const children = pages(async (after) => {
                if (after === null) return root.replies;
                const data = await graphql(replies, { id, after }, signal);
                const parent = record(data.node);
                const current = record(parent.discussion);
                repo(current.repository);
                ensure(parent.id === id && open(current, target));
                return parent.replies;
              });
              for await (const child of children) await collect(child, destination);
            }
          }
          await flush();
          // Keep a small overlap for second-precision timestamps; core dedupes by ID.
          since = Math.max(since, started - 2000);
        },
        p.pollSeconds * 1000,
      );
    },
    async send(message, text, signal) {
      const target = targets.get(message);
      ensure(target && message.room === p.repo && p.reply === true);
      const { number, ...ids } = target;
      const data = await graphql(check, { owner, name, number }, signal);
      ensure(open(record(repo(data.repository).discussion), target));
      const result = await graphql(reply, { input: { ...ids, body: text.replaceAll("@", "&#64;") } }, signal);
      ensure(identifier(record(record(result.addDiscussionComment).comment).id));
    },
  };
}
