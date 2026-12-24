# pear-slowed-reverb

A Windows desktop app for playing YouTube Music, maintained as a fork of Pear Desktop with its own builds and updates.

<img src="https://img.shields.io/badge/platform-Windows--64bit-2b3137?logo=Windows&logoColor=white" alt="Platform" />
<a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-green" alt="MIT" /></a>

![pear-slowed-reverb playing a track in YouTube Music on Windows](web/screenshot.png)

## Quickstart

Needs Node >= 22 and pnpm >= 12 (see `engines` in `package.json`), on Windows. Versions verified on the rewrite host were:

```text
$ node --version
v26.15.1
$ pnpm --version
12.30.1
```

Build the Windows x64 installer from source in three commands:

```bash
git clone https://github.com/nathwn12/pear-slowed-reverb.git
pnpm --dir pear-slowed-reverb install --frozen-lockfile
pnpm --dir pear-slowed-reverb run dist:win:x64
```

Collect the built files from the `pack` folder. The installer is named `YouTube-Music-Setup-3.12.4.exe`: the `artifactName` pattern in `electron-builder.yml` with the `version` from `package.json`. Run it to install. SmartScreen may warn because the build is not signed by a recognised publisher; that is expected for an independent build.

When a release is published, the same installer is attached under [Releases](https://github.com/nathwn12/pear-slowed-reverb/releases), and the in-app updater, which points at this repository in `electron-builder.yml`, offers it from there.

## Use it

Open the app and sign in with your YouTube account. Playback, library, and search work as in Pear Desktop.

- Turn on a player plugin under **Options ▸ Plugins**; each plugin has its own settings there.
- Load a CSS theme under **Options ▸ Visual Tweaks ▸ Themes**.
- If the menu is hidden, press <kbd>Alt</kbd> to reveal it (or the backtick key with the in-app-menu plugin).

There is no central config file. Each plugin exposes its own toggles under Options, and themes are CSS files. The two settings changed most often:

| Setting | Where | Default |
| --- | --- | --- |
| Hide Menu | Options ▸ Visual Tweaks | off — press <kbd>Alt</kbd> to reveal the menu when on |
| Themes | Options ▸ Visual Tweaks ▸ Themes | the built-in theme; add CSS files to switch |

## Why this fork

This repository is a maintained fork of [pear-devs/pear-desktop](https://github.com/pear-devs/pear-desktop). Upstream's MIT licence and copyright stay untouched; see [LICENSE](LICENSE).

- **Own release channel.** `electron-builder.yml` publishes to `nathwn12/pear-slowed-reverb`, so Windows builds and their updates come from here rather than upstream.
- **Upstream plugins intact.** The fork keeps upstream's plugin system, so plugins are enabled the same way as upstream: under Options ▸ Plugins.
- **Windows x64 installer.** The `dist:win:x64` script builds the x64 installer (`nsis-web` target in `electron-builder.yml`).

## Development

<details>
<summary>Checks, tests, and layout</summary>

```bash
pnpm install --frozen-lockfile
pnpm check
pnpm test
pnpm dist:win:x64
```

`pnpm check` runs oxlint, the formatter check, and the TypeScript check. `pnpm test` runs the Playwright suite: an app-launch test plus a README build-output contract test. Source lives in `src/`, tests in `tests/`, and install troubleshooting in [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

</details>

## Status and links

Unverified — as-is, use at your own risk, under the MIT licence in [LICENSE](LICENSE).

- [Issues](https://github.com/nathwn12/pear-slowed-reverb/issues)
- [Releases](https://github.com/nathwn12/pear-slowed-reverb/releases)
- [Upstream: pear-devs/pear-desktop](https://github.com/pear-devs/pear-desktop)
- [MIT](LICENSE)

Original project by th-ch; this fork is maintained by nathwn12.

README rewritten for clarity on 2026-12-24 (readme-law); original project: https://github.com/pear-devs/pear-desktop — see LICENSE above.
