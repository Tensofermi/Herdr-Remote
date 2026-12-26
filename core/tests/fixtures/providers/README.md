# Provider compatibility samples

Sessions, identifiers, and content are synthetic. Versioned layouts come from isolated CLI runs where noted.
SQLite samples are text SQL, with paths and identifiers supplied by the
test inside a temporary home. No credentials, real transcripts or binary
databases are needed.

* codex-0.179.0 captures the column names and types reported by SQLite
  table_info, plus the shape of one user message. Captured with Codex CLI
  0.179.0 on Windows in an empty temporary CODEX_HOME using app-server
  thread/start and turn/start with a disconnected loopback model endpoint.
  No account, thread identifiers, raw prompts, or paths are retained. The
  fixture validates projections, not constraints, indexes, or Linux process
  behaviour. The smaller synthetic fixture remains a minimum-schema test.
* Codex versions follow the upstream file names. State and history may
  change independently.
* claude-2.1.353 contains projections of a live Linux registration and its
  user and assistant rows. The [official npm binary](https://registry.npmjs.org/@anthropic-ai%2fclaude-code-linux-x64/2.1.353)
  reported 2.1.353 both via `claude --version` and in all three records.
  Run `claude -p "Fixture question" --model claude-sonnet-4-6 --tools "" --disable-slash-commands`
  in an empty home with networking restricted to loopback, a placeholder
  API key and a local SSE stub supplying "Fixture reply". Capture
  `sessions/<pid>.json` during the request and `projects/<project>/<id>.jsonl`
  after exit under CLAUDE_CONFIG_DIR. Only public message fields and selected
  metadata are kept. Paths, PIDs, ticks, UUIDs and timestamps are replaced.
* The v1 suffix in claude-registration-v1 and agy-trajectory-v1 denotes
  a synthetic fixture revision. AGY 1.6.1 without sign-in initialized only
  a summaries database, which does not establish its trajectory layout.

For an upstream change add another directory and a corresponding case
in test_herdr_providers.py. Retain the old sample and exercise both success
and refusal when essential identity evidence is missing.
