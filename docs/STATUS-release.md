# Release owner STATUS (rust-standalone)

Repo PapaShokry/PaperGrid-. Push token: vault login "GitHub token" (repo scope, no workflow scope). Never print it. Never touch v1.7.x, never publish `latest.yml`, `/releases/latest` must stay v1.7.5.

## Released
- v1.8.0-preview.2 (daa07bd), left in place.
- v1.8.0-preview.3 at 970ba32, run 46736542353 (build + desktop green). Setup 5,191,847 B, Portable 12,198,400 B.

## Cut procedure that worked
1. Bump version `X` in package.json, package-lock.json (2 places), core/Cargo.toml, native/Cargo.toml, core/Cargo.lock, README preview names. One commit, push to rust-standalone.
2. Dispatch `build.yml` on rust-standalone (POST /actions/workflows/build.yml/dispatches `{"ref":"rust-standalone"}`). Needs build AND desktop green on that exact head. Desktop log must show "Native portable self test OK", "Native installed self test OK", "Installer install, self test and uninstall OK".
3. Download artifact `PaperGrid-desktop-windows-x64` of that run; keep only `PaperGrid-Setup-Rust-X.exe` and `PaperGrid-Portable-Rust-X.exe` (drop latest.yml).
4. Create the release as a DRAFT (prerelease true, make_latest "false", target = tested sha), upload both assets, then publish.
5. The workflow also triggers on `v*` tag push and would attach latest.yml and other files. Cancel that run right after publishing (POST /actions/runs/<id>/cancel) and check the asset list has only the two exe files.
6. Check /releases/latest is still v1.7.5.

## Known issues
- Tests that boot the Node server (`../src/main` startServer) do not belong on this branch (src/main.js is a stub). test/ui-search-race.test.js was removed here; it stays on main. Do not cherry-pick it.
- native-extract-hang / native-extract-office have a 10 s startup timeout that flaked once on a loaded runner; rerun-failed-jobs fixed it. Raising to 30 s is a cheap fix.
- Nobody has tested on a real Windows PC or real library. Say so in release notes.

## Preview 4 (in progress)
Plan: docs/preview4-plan.md. Final head due about 4:00am EET Dec 2. Then bump to 1.8.0-preview.4, run CI on the exact head, cut per procedure above, report URL, asset sizes, sha, run id to Main.
