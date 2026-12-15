# GitHub Discussions profile

Use a separate personal account to answer questions on a single GitHub.com
repository. This profile polls the [GitHub Discussions GraphQL API](https://docs.github.com/en/graphql/guides/using-the-graphql-api-for-discussions)
over HTTPS. It does not install a webhook. The only remote write is
[`addDiscussionComment`](https://docs.github.com/en/graphql/reference/discussions#adddiscussioncomment).
It does not edit posts, create issues, change code or push commits.

## Set up

1. Enable Discussions for the target repository. Check that the responding account
   can read and comment there. Use a [fine-grained personal access token](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
   for that account. Select only this repository and grant **Discussions: read and
   write** plus the automatically included metadata permission. Do not grant
   Contents write, Actions, Issues, pull request or administration permissions.
   Use a short expiry and get organization approval if required. Check the
   [GraphQL authentication requirements](https://docs.github.com/en/graphql/guides/forming-calls-with-graphql#authenticating-with-graphql)
   if your organization disallows these tokens; do not substitute an unrestricted personal token.
2. Set `PERSEPHONE_DISCUSSIONS_TOKEN` in the process environment, never in the JSON,
   `modelEnv`, the repository, prompts, or logs. Restart after rotating the token.
3. Add the following entry to `profiles`. Replace every example identifier and
   supply the existing absolute path of a clean local reference checkout as `tree`.
   Use only a tree whose contents may be disclosed to the audience of the discussion.
   Do not include secrets, unpublished code or private working files.

```json
{
  "id": "widget-help",
  "kind": "discussions",
  "repo": "Acme/widget",
  "tree": "/srv/persephone/widget",
  "login": "helper",
  "tokenEnv": "PERSEPHONE_DISCUSSIONS_TOKEN",
  "allow": ["octocat"],
  "pollSeconds": 60,
  "reply": true
}
```

Use the canonical `owner/name` spelling returned by GitHub. The connector checks
the token's viewer against `login` and pins the repository node ID for the run.
It rechecks the discussion and repository before posting. A renamed or moved
repository, wrong token owner, or closed/locked discussion prevents replies.
Use exact GitHub account logins without `@` in `allow`. **Omitting `allow` permits
any human GitHub user who can post there to request a reply.** Everyone who can
read the thread can see the result, even if they cannot request a reply.

## Operation

- Set `reply: true` only when ready to post. Start with a restricted test repository
  and allowlist. From an allowed account, create a new comment such as
  `@helper How do I run the tests?`. Confirm the answer appears in its thread.
  An unmentioned comment and a comment from an unlisted account should get none.
- Requests need a standalone, case-insensitive `@login` in a discussion title,
  body, comment or reply. This is a text match, not a GitHub notification;
  a quoted mention can also match. Emails and longer logins do not match.
  Self-authored messages, bots, edited posts, hidden or deleted comments and
  locked or closed discussions are skipped.
- A discussion starter gets a top-level comment. Responses to comments and
  nested replies stay under their top-level comment. Literal `@` signs in the
  answer are escaped to avoid pinging other accounts.
- Polling starts at launch, without replaying history or messages posted while
  stopped. Keep the system clock synchronized. The default poll is 60 seconds
  (minimum 15). Each active thread can require several paginated reads; increase
  the interval on busy repositories. Reads retry with backoff; an uncertain write
  is not automatically retried. No persistent polling cursor is stored.

Run `bun test apps/persephone/test/discussions.test.ts` from the repository root
to exercise synthetic GraphQL requests. These tests do not access any repository
or verify live permissions.
