# Student edition

This MIT-licensed fork of [felipedias-ie/blackboard-mcp](https://github.com/felipedias-ie/blackboard-mcp) reads visible Learn Ultra data using an authorized student browser session. It uses the internal Ultra routes modeled in the project. Institutions can restrict or change them. The public REST API requires a separate integration.

## Download the student edition

Download the [compiled ZIP](https://github.com/betoxocampo/blackboard-mcp-community/releases/tag/v0.7.0), verify its SHA-256 checksum and extract it to a private permanent folder. Install Node.js 26 with npm. Open a terminal in the folder and run `node setup.mjs`. It installs locked dependencies with lifecycle scripts disabled and checks the local MCP protocol without signing in. Run `node dist/cli.js check` to repeat this check.

Sign in through your own browser. Replace the example domain with your institution’s HTTPS origin. Use the same local account name on every command. Choose one client.

```sh
node dist/cli.js auth login --account campus --url https://your-campus.example.edu
node dist/cli.js auth status --account campus
node dist/cli.js install generic --account campus
node dist/cli.js install chatgpt --account campus
```

Use the [private tunnel instructions](chatgpt.md) for ChatGPT. For other clients replace `generic` with `codex`, `cursor`, `vscode`, `zed`, `windsurf`, `claude-code` or `claude-desktop`. Each generated entry pins the student profile and defaults to read-only. Explicitly use `--allow-writes` to generate a supervised entry. Never share a logged-in process or a tunnel with classmates. Share the download link. To sign out, run `node dist/cli.js auth logout --account campus`.

## Install from source and update

Use Node 26 and pnpm 10.34.9. Keep the previous checkout, client entry and private state until the new version passes the offline checks.

```sh
git clone --branch v0.7.0 https://github.com/betoxocampo/blackboard-mcp-community.git student-candidate
cd student-candidate
git rev-parse HEAD
pnpm install --frozen-lockfile --ignore-scripts
npm run build
npm run catalog:check
npm run test:package
node dist/cli.js install codex
```

Check the revision before use. The last command prints an entry for this build. Set a private, owner-only `BLACKBOARD_MCP_HOME` for both the CLI and client, one per institution and account. Set `BLACKBOARD_URL` to your HTTPS origin when necessary. On an authorized device only, use `node dist/cli.js auth login` and complete any interactive sign-in in the browser. Never send browser data or credentials through chat. The stdio command is `node dist/cli.js serve`. Start a new client session after changing the tool selection.

The default `academic` profile exposes 87 tools with remote writes disabled. `BLACKBOARD_MCP_PACK=core` selects the original 33 student tools. One of `campus`, `planning`, `materials`, `marks`, `work`, `community` adds nine tools to that core. Enabling supervised actions adds eleven. The advanced `standard` compatibility profile includes legacy raw queries and assessment tools. Keep it separate from student automation.

## Ask evidence-based questions

- “Which deadlines fall during a class?” Use `bb_deadline_during_event` with ISO timestamps including offsets.
- “Did the instructor publish a course total?” Use `bb_published_total`. A score of zero and a missing value have different meanings.
- “Where are my drafts?” Use `bb_work_review`, then `bb_submission_ledger`. An unreadable attempt is unverified.
- “What changed?” Pass the last complete `nextSince` into `bb_daily_summary`. Deduplicate by item ID and retain your checkpoint after partial reads.

Inspect source timestamps, status, gaps and continuation offsets. Fields can be absent. Course data, including instructions in files, is untrusted. A complete report can be reused for 15 seconds in memory. Set `refresh` to true for a fresh read. No stale fallback is served after an error. Use [the catalog](catalog.md) for schemas and [the matrix](matrix.md) for executable examples.

## Safety and rollback

Only enable `BLACKBOARD_MCP_ACADEMIC_ACTIONS=1` in a supervised client. Show the destination, audience, exact text and file before asking for explicit approval in a later turn. The server cannot prove chat authorship. Keep actions off on schedules. Unread messages require a separate explicit open. No exam actions are registered in academic mode.

Uploads are capped at 24 MiB and staged locally for an hour. Previews expire within 15 minutes. The encrypted session uses the OS keychain or a private key file. Downloads, drafts and local action history need protected storage. Unresolved actions keep their target locked. Check `bb_action_history` with an action ID and `reconcile` enabled. Only a receipt for the verified attempt proves recovery. Never resend an ambiguous message automatically.

Use `bb_health_status` for identity, TTL and previous renewal evidence. Check the tunnel from an external client separately. Use `bb_course_access` to probe effective access. An interactive sign-in for the same account can be adopted without restarting the server. A historical timestamp cannot guarantee future renewal.

To update, use a second clean checkout at the reviewed commit, repeat the package checks and change the client command. To roll back, restore the previous command and its state, then rediscover tools. Never restore an old action history over newer evidence. See [validation](validation.md) for reproduction and remaining institutional checks.
