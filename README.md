# BuildTage Distribution

Mod set, configuration and file hosting for [BuildTage Launcher](https://github.com/Asesu23/buildtage-launcher) and the CBO server.

This repository is the single source of truth for what the launcher installs and what the server runs. It holds the server definitions that [Nebula](https://github.com/dscalzi/Nebula) turns into a `distribution.json`, which the launcher reads on startup. A GitHub Actions workflow runs Nebula on every push to `main` and publishes the result to GitHub Pages at `https://cdn.nekrasovdev.space/`. A second workflow applies the same mods and configs to the Docker container that runs the server.

## How it works

1. A push to `main` starts the `Publish distribution` workflow.
2. `scripts/normalize-names.mjs` renames files whose names cannot be used in URLs, for example `mod%20name.jar` becomes `mod name.jar`. The renaming happens in the build only, the repository is not changed.
3. `scripts/stage-service-mods.mjs` moves the mods that Forge can only find in the `mods` folder to `files/mods/`, see [Mods that load early](#mods-that-load-early). Like the renaming, this happens in the build only.
4. `scripts/mirror-cef.mjs` mirrors the Chromium runtime that MCEF downloads when the game starts and generates the MCEF client config, see [Chromium runtime](#chromium-runtime).
5. The workflow installs Java 17 and Node.js 22 and runs the Forge installer without a window (`scripts/prepare-forge.mjs`), because Nebula expects it to be run by hand. Then it fetches Nebula and runs `generate distro` against this repository.
6. `scripts/collect-site.mjs` copies exactly the files referenced by `distribution.json` into `site/`, fails if one of them is missing or if the same mod is present twice, and checks the 1 GiB limit of GitHub Pages when that is the hosting target. The Chromium runtime mirror is copied to `site/java-cef-builds/` and counts toward that limit.
7. The `site/` folder is published to the configured hosting target, GitHub Pages by default.
8. If server deployment is enabled, the `Deploy server` workflow starts after a successful publish and updates the Minecraft server, see [Server deployment](#server-deployment).

## Repository layout

```
meta/distrometa.json                   distribution-wide metadata
servers/<id>/servermeta.json           server name, address and Forge version
servers/<id>/forgemods/required/       mods for players and the server
servers/<id>/forgemods/optionalon/     optional mods, enabled by default, players only
servers/<id>/forgemods/optionaloff/    optional mods, disabled by default, players only
servers/<id>/files/                    configs and other files for players
servers/<id>/files/config/             configs for players and the server
servers/<id>/files/tacz/               gun packs for players and the server
servers/<id>/server/mods/              mods for the server only
servers/<id>/server/config/            configs for the server only
servers/<id>/server/tacz/              gun packs for the server only
servers/<id>/server/exclude.txt        files that must not be sent to the server
scripts/normalize-names.mjs            fixes file names that would break URLs
scripts/stage-service-mods.mjs         moves mods that Forge finds only in the mods folder
scripts/mirror-cef.mjs                 mirrors the Chromium runtime that MCEF downloads
scripts/prepare-forge.mjs              installs Forge into the cache that Nebula reads
scripts/collect-site.mjs               builds the folder that gets published
scripts/deploy-server.mjs              syncs mods, configs and gun packs into the server container
repomix.config.json                    settings for packing the repository with Repomix
```

## Updating the mod set

1. Add, replace or remove jars in `servers/<id>/forgemods/required/`. Mods that only the server needs go to `servers/<id>/server/mods/`. Mods that only players need, such as a minimap or shaders, go to `optionalon/` or `optionaloff/`, or into `server/exclude.txt` if they have to stay mandatory.
2. Optionally raise `meta.version` in `servermeta.json`.
3. Commit and push. The workflow republishes the site, and players receive the changes the next time they start the launcher. If server deployment is enabled, the server receives the mod set as well.

## Configs

Everything in `servers/<id>/files/` is installed into the game directory of the player under the same relative path. For example, `servers/<id>/files/config/<mod>-common.toml` ends up as `config/<mod>-common.toml`. The launcher checks these files on every start and restores the repository version of any file that was changed locally.

Files that players may change, such as client settings, can be listed in `untrackedFiles` in `servermeta.json`. An untracked file is downloaded when it is missing and is never replaced afterwards:

```json
"untrackedFiles": [
  {
    "appliesTo": ["files"],
    "patterns": ["config/*-client.toml"]
  }
]
```

Configs in `files/config/` are applied to the server too, see below.

## Mods that load early

Forge reads most mods from the mod list that the launcher passes on the command line. Jars that provide a coremod (transformation service), a mod locator or a dependency locator are different: Forge finds them only in the `mods` folder of the game directory, before it looks at that list. Such a jar that is only in the mod list is never loaded on the client, its network channels are missing and the server closes the connection with `mismatched mod channel list`.

During the build, `scripts/stage-service-mods.mjs` looks for these jars in `forgemods/required/` by the service files inside them and moves them to `files/mods/`. The launcher installs everything from `files/` into the game directory, so the jars end up in the `mods` folder of the player. The repository is not changed and nothing has to be placed in `files/mods/` by hand. The server is not affected, it still reads the same jars from `forgemods/required/`.

A jar in `forgemods/optionalon/` or `forgemods/optionaloff/` that needs this is reported and left in place, because moving it would make it mandatory. To list what would be moved without changing anything, run:

```
DRY_RUN=true node scripts/stage-service-mods.mjs
```

## Chromium runtime

MCEF, the browser library in the mod set, downloads the Chromium runtime (java-cef) from `mcef-download.cinemamod.com` the first time the game starts, and the game shows a progress screen until it finishes. Depending on the connection to that host this can take a long time or fail, so the build mirrors the runtime next to the mods and points MCEF at the mirror.

During the build, `scripts/mirror-cef.mjs` does the following:

1. It reads the `java-cef-commit` attribute from the manifest of the MCEF jar, which identifies the runtime that this MCEF version asks for.
2. For every platform it downloads the archive and the checksum from the upstream host, verifies the archive against the published SHA-256 and stores both under `java-cef-builds/<commit>/`, the layout that MCEF requests. A platform that upstream does not publish is skipped with a warning. The checksum file is rewritten to the bare hash, so its content depends on the archive only and players do not download the runtime again because upstream changed the formatting.
3. It writes `config/mcef/mcef.properties` into `servers/<id>/files/`, with `download-mirror` set to `BASE_URL`. Like the other build steps, this changes the workspace only. The file is listed in `.gitignore`, and the Minecraft server does not receive it because `Deploy server` does not run this script.

`scripts/collect-site.mjs` publishes the archives together with everything else. They are cached between runs, so a normal publish does not download them again, and an MCEF update is picked up automatically because the commit is read from the jar. The mirror address follows `BASE_URL`, so moving the files to another host needs no config change.

The game still downloads the runtime itself, once per player, but from the distribution host. A player whose platform is missing from the mirror cannot download it, which is why all six platforms are mirrored by default. Two optional repository variables change that:

| Variable | Default | Meaning |
| --- | --- | --- |
| `CEF_PLATFORMS` | `windows_amd64,windows_arm64,linux_amd64,linux_arm64,macos_amd64,macos_arm64` | Comma-separated platforms to mirror |
| `CEF_COMMIT` | read from the MCEF jar | Commit to mirror, for an MCEF build whose manifest has no `java-cef-commit` |

The archives are large. The 1 GiB limit applies to GitHub Pages only. With that target the build fails when the site exceeds it and names the cause, and the way out is to limit `CEF_PLATFORMS` to the platforms that the players use, for example `windows_amd64`, or to switch to R2, which has no such limit, see [Hosting targets](#hosting-targets).

## Server deployment

The `Deploy server` workflow keeps the `CBO` Docker container in sync with the repository. It can always be started by hand. With the `DEPLOY_SERVER` variable set to `true` it also starts after every successful `Publish distribution` run.

| Repository path | Players | Server |
| --- | --- | --- |
| `forgemods/required/` | yes | yes |
| `forgemods/optionalon/`, `forgemods/optionaloff/` | yes | no |
| `files/config/` | yes | yes, except `*-client.toml` |
| `files/tacz/` | yes | yes |
| other paths in `files/` | yes | no |
| `server/mods/` | no | yes |
| `server/config/` | no | yes, overrides `files/config/` |
| `server/tacz/` | no | yes, overrides `files/tacz/` |

Files that must stay out of the server, for example client-only mods that have to remain mandatory for players, are listed in `servers/<id>/server/exclude.txt`. Each line is a pattern relative to the data directory of the server, `*` matches any characters, the case is ignored and lines starting with `#` are comments:

```
mods/embeddium-*.jar
mods/fancymenu_*.jar
config/fancymenu/*
tacz/<pack>/*
```

A listed file is never sent. If it is already on the server, it is removed and moved to the backup folder.

Each run works as follows:

1. File names are normalized as in the publish workflow, then `scripts/deploy-server.mjs` builds the wanted state from the paths above, without the files listed in `exclude.txt`.
2. Mods are compared by SHA-256 with the jars in the mods folder, so manual changes there are reverted. Other files in that folder are never touched. An empty mod set is refused, which protects the server from a wrong path. If the container has a `/mods` mount, which the image copies into `/data/mods` on every start, the jars are written to the host folder behind that mount, and the stale copies of replaced or removed jars are deleted from `/data/mods`.
3. Configs and gun packs are compared with the manifest of the previous deployment instead of the live files, because mods often rewrite their own configs. A file is sent only when its content in the repository changed, and a file removed from the repository stays on the server. A file that is not in the manifest yet is skipped if the server already has the same content.
4. If nothing changed, the run ends here. A push that only touches the README does not restart the server.
5. Write access is checked for every file that is about to change. A missing permission fails the run before the server is touched.
6. Players who are online are kicked with a message that the server restarts for an update, so they do not see the generic "Server closed" screen. The command goes through `rcon-cli` or `mc-send-to-console` inside the container, both ship with the `itzg/minecraft-server` image, and the step is skipped if neither works. Then the container is stopped with a grace period of two minutes, so the world is saved.
7. The changes are copied in. Replaced and removed files are moved to `.deploy-backup/<timestamp>/` in the data directory first, the last five backups are kept.
8. The container is started and the run waits until its health check passes. If the server crashes while starting, the run stops waiting at once, stops the container and prints the error lines from its log. For a Mixin failure it also prints the last mixins that were applied, the last one is the mod that broke the start. A start that is merely slow fails after ten minutes and leaves the container running.

To roll back, revert the commit. The next run puts the previous files back.

### Setting it up

The job runs on a [self-hosted runner](https://docs.github.com/actions/hosting-your-own-runners) installed on the machine that hosts the container. The runner only makes outgoing connections, so no port has to be opened for deployments.

1. Add a runner to the repository (Settings, Actions, Runners) with the label `cbo` and install it as a service.
2. Run the service as a user that can use Docker and write to the data directory of the container and to the mods folder behind its `/mods` mount, if there is one.
3. Start the `Deploy server` workflow by hand with `dry_run` enabled. It lists the changes without touching the server. The first run makes the `mods` folder match the repository, so every jar that is not in the repository would be moved to the backup folder.
4. Start it by hand again without `dry_run` to apply the changes.
5. Set the repository variable `DEPLOY_SERVER` to `true` to deploy after every successful publish. Without it the workflow never starts on its own, so forks are not affected.

Optional repository variables:

| Variable | Default | Meaning |
| --- | --- | --- |
| `SERVER_ID` | `CBO-1.20.1` | Folder in `servers/` to deploy |
| `CBO_CONTAINER` | `CBO` | Name of the Docker container |
| `CBO_DATA_DIR` | read from the container | Host path that is mounted at `/data` in the container |
| `CBO_MODS_DIR` | read from the container | Host folder that receives the mods: the `/mods` mount if there is one, otherwise `mods` in the data directory |

The `cbo-server` environment can be protected with required reviewers (Settings, Environments) if each deployment should be confirmed by hand.

### Security and limits

- The workflow starts only after `Publish distribution` runs on `main` and from manual runs. It has no pull request trigger, so code from forks never reaches the runner. Keep it that way.
- Anyone who can push to `main` can run code on the runner, so restrict write access to the repository accordingly.
- The restart is immediate. Players who are online are disconnected, and the world is saved by the normal shutdown.

## Hosting targets

The same build can be published to two places. The `DEPLOY_TARGET` repository variable (Settings, Secrets and variables, Actions, Variables) selects one:

| Value | Where the files go |
| --- | --- |
| `pages` (default) | GitHub Pages, served from the custom domain |
| `r2` | A Cloudflare R2 bucket, uploaded through its S3 API |

`BASE_URL` is another repository variable, it defaults to `https://cdn.nekrasovdev.space/`. It is the public address the files are served from and it is written into `distribution.json`, so it has to match the real host.

### Switching to R2

1. Create a bucket, connect a custom domain to it and create an API token with read and write access to that bucket.
2. Add the repository secrets `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` and `R2_BUCKET`.
3. Set the variable `DEPLOY_TARGET` to `r2` and `BASE_URL` to the public address of the bucket, for example `https://cdn.example.com/`.
4. Point the launcher at the new address (`CDN_URL` in `app/assets/js/apiconstants.js` of the launcher repository) and release a new launcher build.
5. Run the workflow. `distribution.json` is uploaded last, so players never see a list that refers to files that are not there yet.

### Size limit and alerts

Before anything is uploaded to R2, the workflow adds up the size of the site and of the `launcher/` folder that is kept next to it, and compares the total with the limit. The limit is the repository variable `R2_MAX_GB`, 10 by default, which is the free storage tier of R2. Above it the run fails and nothing is published. Above 80 percent of it the run succeeds with a warning. The sizes of the largest folders are written to the summary of the run.

Failed runs are reported by GitHub as usual. To get the same message in a chat as well, add the repository secret `ALERT_WEBHOOK_URL` with a Discord compatible webhook address. It is optional.

## Notes

- GitHub Pages accepts a site of up to 1 GiB, so this setup fits mod sets of that size. Larger sets need another host. The URLs inside `distribution.json` are built from `BASE_URL` in the workflow, so moving the files only means changing that value and the DNS record.
- Commit only mods that may be redistributed, the repository is public.
- Keep one version of each mod. Forge refuses to load two files of the same mod, on players' machines and on the server, so the build fails when a mod is present twice.
- File names are normalized during the build: percent escapes such as `%20`, left over from browser downloads, are decoded, and the characters `%`, `#` and `?` that remain are replaced with `_`, because Nebula writes names into URLs unescaped. The repository is not changed. Run `node scripts/normalize-names.mjs` locally to apply the same renames and commit them.
- Never commit secrets. Configs that contain tokens or passwords do not belong here, they would be public too.
- Nebula is cloned from its default branch on every run. Pin a commit in the workflow for reproducible builds.