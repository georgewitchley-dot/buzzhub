# BuzzHub: rules for every change

BuzzHub has two servers that must stay identical:

- `server/src/` (Node + SQLite) is **live on Railway today** (`railway.json` runs `npm start`).
- `backend/` (Go + Postgres) is the replacement. It answers every route the same way and takes over on
  switch-over day (HANDOFF.md section 0, last checkbox).

**Every server change goes into both, in the same pull request**: bug fixes, new routes, changed
messages, lists, settings and background jobs. Never fix only one side. The React client talks to
either server, so client-only changes need nothing extra.

Before committing a server change:

1. `cd server && npm test`
2. `cd backend && gofmt -l internal && go vet ./... && go test ./...`
   - `TestRoutesMatchNode` fails if a route exists on only one server.
   - `TestLicenseListsMatchNode` fails if the licence lists differ.
   - `TestAutopilotJobListsMatch` fails if `autopilot-jobs.json` and `autopilot_jobs.json` differ.
   - With `TEST_DATABASE_URL` set, the database tests run too.
3. For a change in behaviour, run that area's Node-vs-Go contract test: `tests/run_all.sh <area>`
   (fresh, identical data for both servers via `tests/fresh.sh`), or all of them with
   `tests/run_all.sh`. Needs a local Postgres on port 54329; setup and details in `tests/README.md`.

How to port Node code to Go: `backend/PORTING.md`.

## Rules for every repository
- Every repository has a CLAUDE.md. When the owner states a new rule or changes one, add it to the CLAUDE.md of each repository it applies to, in the same change.
- Never send the owner's or anyone else's personal details (names, emails, phone numbers) to outside services. Keep the owner's email address out of code, commits and pull requests.
- No real customer, client or employee names in code, tests, commits or pull requests. Tests use made-up names such as "Ann Sample" or "Pat Example".
- No AI model names or IDs in code, commits or pull requests.
- Never commit secrets. Do not read hosting variables with a tool that shows their values.
- Never force-push or rewrite history. Stop only the processes you started.
- Work on a branch and open each pull request as a draft.
- **Merging:** when the checks pass and the pull request is mergeable, mark it ready, squash-merge it and confirm the deploy finished.
