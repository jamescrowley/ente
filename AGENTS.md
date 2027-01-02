# Repository Guidelines

## Project Structure & Module Organization

Ente is a monorepo for end-to-end encrypted products.

- `server/` contains Museum, the Go API server, with database migrations in `migrations/` and tests alongside packages.
- `web/apps/` and `web/packages/` contain Next.js applications and shared TypeScript code. `desktop/` contains the Electron client.
- `mobile/apps/` and `mobile/packages/` contain Flutter applications and shared libraries. App code, assets, and tests live in `lib/`, `assets/`, and `test/` respectively.
- `android/` and `apple/` contain native apps and packages.
- `rust/crates/`, `rust/bindings/`, and `rust/apps/` contain shared Rust logic, language bindings, and applications including the current CLI. Follow `rust/AGENTS.md`. The Go CLI in `cli/` is deprecated.
- `docs/docs/` contains user documentation. `infra/` contains infrastructure tooling.

## Build, Test, and Development Commands

Run commands from the relevant component directory. Consult its README for prerequisites.

- `server/` — `docker compose up --build` starts Museum, PostgreSQL, and MinIO. `./scripts/lint.sh` checks Go code.
- `web/` — `npm ci`, `npm run dev`, `npm run build`, and `npm run lint` install dependencies, serve Photos locally, build, and check code.
- `desktop/` — install web dependencies first, then run `npm ci` and `npm run dev`.
- `mobile/` — `flutter pub get --enforce-lockfile` installs dependencies. Generate bindings with `cargo codegen frb` from `rust/`, then run `flutter run --flavor independent` from `mobile/apps/photos/` on Android.
- `rust/` — `cargo build`, `cargo fmt`, and `cargo clippy`. `cargo run -p ente-cli -- --help` launches the CLI help.

## Coding Style & Naming Conventions

Format TypeScript with Prettier (four spaces). `npm run lint` also runs ESLint and TypeScript checks. Use `gofmt` for Go, `cargo fmt` for Rust, and `dart format` and `flutter analyze` for Dart. Follow existing naming conventions, such as Rust and Dart `snake_case` filenames and PascalCase types.

## Testing Guidelines

Test all affected behavior, including user-facing flows. Use `npm test` (Vitest) and `npm run test:e2e` (Playwright) in `web/`, `flutter test` in affected mobile packages, `./scripts/test-with-postgres.sh docker` in `server/`, and `cargo test -p <crate>` in `rust/`. Follow existing patterns (`*.test.ts`, `*.spec.ts`, `*_test.dart`, `*_test.go`). Consult component CI workflows for integration prerequisites.

## Commit & Pull Request Guidelines

Keep changes small and focused. Recent commits use prefixes such as `[server]` and `[mob][photos]` followed by imperative summaries. Discuss UX changes with maintainers before coding. Complete the PR template's Description and Tests sections, link relevant issues, and include before/after screenshots and details of tests performed. See `CONTRIBUTING.md`.
