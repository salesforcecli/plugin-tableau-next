## Contributing

1. Please read our [Code of Conduct](CODE_OF_CONDUCT.md).
1. Please create a new issue [here](https://github.com/forcedotcom/cli/issues) before starting any work so that we can also offer suggestions or let you know if there is already an effort in progress.
1. Fork this repository (external contributors) or branch off `main` (committers).
1. [Build the plugin locally](README.md#build).
1. Create a topic branch based on `main`. This is recommended but not required if contributing using a fork.
1. Edit the code in your fork/branch.
1. Write appropriate tests for your changes. Try to achieve at least 95% code coverage on any new code. No pull request will be accepted without associated tests.
1. Sign the Salesforce [CLA](#cla).
1. The CLI team will review your pull request and provide feedback.

### One-Time Setup

1. Install [Node.js](https://nodejs.org). Use the version specified in the `engines` field of package.json. If you work with multiple Node versions, consider using [nvm](https://github.com/nvm-sh/nvm).
1. Install [Yarn v1](https://classic.yarnpkg.com): `npm install --global yarn`
1. Configure [git commit signing](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification).

### CLA

External contributors are required to sign a Contributor License
Agreement. You can do so by going to https://cla.salesforce.com/sign-cla.

## Branches

- We work in branches off of `main`.
- Our release (aka. _production_) branch is `main`.
- Our work happens in _topic_ branches (feature and/or bug-fix).
  - Feature as well as bug-fix branches are based on `main`
  - Branches _should_ be kept up-to-date using `rebase`

## Pull Requests

- Develop features and bug fixes in _topic_ branches off main, or forks.
- _Topic_ branches can live in forks (external contributors) or within this repository (internal contributors).
  - When creating _topic_ branches in this repository please prefix with `<initials>/`. For example: `mb/refactor-tests`.
- Use [conventional commits](https://www.conventionalcommits.org/en/v1.0.0/#summary) to drive semver versioning. Examples:
  - `chore: my chore message` --> No release
  - `fix: my fix message` --> Patch release
  - `feat: my feat message` --> Minor release
- PRs will be reviewed and merged by the CLI team.

## Testing

All changes must have associated tests. This plugin uses a combination of unit testing and NUTs (non-unit tests).

- Run unit tests with `yarn test`. Tests use the mocha framework and are located in the `test` directory with the naming pattern `<test-file>.test.ts`.
- Run integration tests (NUTs) with `yarn test:nuts`. NUTs use the [cli-plugins-testkit](https://github.com/salesforcecli/cli-plugins-testkit) framework and run against the default devhub in your environment.

### Running NUTs locally

The NUTs run the built plugin, so build first:

```bash
yarn build && yarn test:nuts
```

Without any setup, this runs the flag-validation NUTs, which need no org, and skips the round trips (`*RoundTrip.nut.ts`), naming the environment variables they're missing.

#### Dashboard round trip

Creates a dashboard with one text widget in a source org, exports it, imports it into a target org, then deletes both copies. Both orgs need Data Cloud and Tableau Next enabled.

You need a workspace in each org that's used only by this test. Each run creates its dashboard with a new name (`NUT_RoundTrip_<unique suffix>`), from `test/fixtures/round-trip-dashboard.json`. So overlapping runs don't collide, and a leftover from an interrupted run doesn't block later runs. The test deletes only that run's dashboard, by its id. If an interrupted run leaves one behind, delete it from the workspace by hand.

Log in to both orgs once:

```bash
sf org login web --instance-url <source-org-my-domain-url> --alias <source-org-alias>
sf org login web --instance-url <target-org-my-domain-url> --alias <target-org-alias>
```

Then run only the round trips:

```bash
export TN_SOURCE_ORG=<source-org-alias>
export TN_SOURCE_WORKSPACE=<source-workspace-api-name>
export TN_TARGET_ORG=<target-org-alias>
export TN_TARGET_WORKSPACE=<destination-workspace-api-name>
yarn build
yarn mocha "test/commands/tableau-next/*RoundTrip.nut.ts" --timeout 900000
```

The test session gets its own home directory, but this test runs the CLI with your real home directory and keychain so that it can use your existing logins. Don't set `TESTKIT_HOMEDIR`: the testkit switches to the file-based keychain, which can't read logins stored in the macOS Keychain.

Before it creates anything, the test checks that the source org has the Tableau Next export API. If it doesn't, the test logs why and skips every step, so nothing is created or imported.

The test retries API calls that fail with a temporary error, such as a 5xx response, a timeout or a dropped connection. It retries up to 3 times, waiting 5, 15 and then 30 seconds, and logs each retry. It doesn't retry 4xx errors or failed assertions. It doesn't retry the import either, because a retry could import a second copy.

#### Semantic model and shared visualization round trips

Two more round trips use the same environment variables and workspaces, and work the same way: unique names per run, cleanup by id, and the same checks and retries.

- `semanticModelRoundTrip.nut.ts` creates a base semantic model from `test/fixtures/round-trip-semantic-model.json` (three joined objects, two calculated dimensions, two calculated measures, two metrics, two parameters, a logical view that joins orders to returns, and business preferences text) and an extension model on it from `round-trip-semantic-model-extension.json`. It exports the extension with its base, checks the import creates the base first, both match the source and the parameters, the logical view and the business preferences come across, and queries the extension in the target org.
- `sharedVisualizationRoundTrip.nut.ts` creates that base model, four visualizations on it (`round-trip-superstore-visualizations.json`: a line, two bar charts and a heatmap, one with a click action that opens a URL) and two dashboards. The first (`round-trip-superstore-dashboard.json`) has two pages with all four visualizations, a text header, a region filter, two metric cards, two parameter controls (one with a query token) and a button that opens the second page. The second (`round-trip-viz-dashboard.json`) shows the line chart too. It exports both dashboards with their dependencies, and checks the import creates each visualization and the model once, the dashboards show the new visualizations, the visualizations, the filter, the parameter controls and the token read the new model, and the click action and the button come across.

Both need the `Superstore_Orders__dlm`, `Superstore_Returns__dlm` and `Superstore_People__dlm` data model objects, mapped and with data, in both orgs, from the Superstore sample's orders, returns and people files. If either org lacks one, the test logs which and skips.

#### Visualization, workspace, overwrite and pre-write check round trips

These work the same way too:

- `visualizationRoundTrip.nut.ts` exports a visualization on its own, without its semantic model. It creates the model in both orgs, and checks the import creates only the visualization, and the visualization reads the target org's model.
- `workspaceRoundTrip.nut.ts` creates its own source workspace with a visualization and a dashboard that shows it, on a model the workspace only references. It exports the workspace, and checks the file holds the visualization and the dashboard but not the model. The import fails until the target org has the model, then creates both assets in the destination workspace, on the target org's model. Import doesn't change the destination workspace's label or description.
- `overwriteRoundTrip.nut.ts` imports a dashboard, then imports it again with a new label. Import never prompts. Without `--overwrite` it fails with `AssetsExistError`, also with `--dry-run`, and changes nothing. With `--dry-run --overwrite` it reports `would-update`, and with `--overwrite` it updates the dashboard in place.
- `preWriteChecksRoundTrip.nut.ts` breaks one thing at a time and checks the import fails with the error that names it, before writing anything: a destination workspace that doesn't exist, a dashboard that's already in another workspace of the target org (also with `--overwrite`), a missing dependency, a missing data model object, and a missing dataspace. The last three edit a copy of the export file.
- `crossReleaseRoundTrip.nut.ts` is for orgs on different releases, such as a newer sandbox as the source and an older production org as the target. It reads each org's version from `/releaseVersion.jsp` and works out the expected version itself, without the plugin's version code, so a bug there can't make the plugin and the test agree. It checks that export reads at the lower of the two and the file's manifest says so. It checks that import refuses a file newer than the target with `TargetVersionTooLowError`, also with `--dry-run`, before writing anything. When the source is newer, the refused file is a real export read at the source version (`--target-version`). It's also refused when it's a copy of the export edited to one patch and one release above the target. Then it imports the lower-version file. The real newer-file check needs the source org to be on a newer release than the target: with both on the same version, or the source older, it skips, and only the edited-file check tests the refusal. The suite still passes then, so to cover a newer sandbox to an older production org, run it against orgs on those releases.

The visualization and workspace round trips, and the data checks of the pre-write round trip, need the Superstore data model objects; without them they skip. The overwrite round trip and the workspace checks use a dashboard with a text widget, so they don't. The workspace round trip and the pre-write round trip create workspaces of their own, which they delete at the end.

#### In CI

Three workflows run the tests:

- **unit tests** (`.github/workflows/test.yml`) runs on every push to a branch other than `main`. It runs the unit tests and the NUTs that need no org. It doesn't log in to any org, so the round trips skip.
- **smoke test** (`.github/workflows/smoke-test.yml`) runs on every push to `main`. It runs only the dashboard round trip.
- **full test** (`.github/workflows/full-test.yml`) runs every round trip (`*RoundTrip.nut.ts`): dashboard, semantic model, shared visualization, visualization, workspace, overwrite, pre-write checks and cross-release. It runs only when you start it.

The smoke and full tests run on Ubuntu, against the Test2 org (source) and the Test1 org (target). Each run creates its own source and target workspaces, named `NUT_CI_<run>_<attempt>_Source` and `_Target`, and deletes them at the end, even when a test fails.

To test a pull request against the orgs, in the Actions tab select **smoke test** or **full test**, click **Run workflow** and pick the pull request's branch. This needs write access to the repository, so the branch must be in this repository, not a fork.

The secrets give CI a long-lived login to the test orgs, and this repository is public. So CI must log in as a dedicated integration user in each org, never as an admin or a person:

- Use the Salesforce Integration user license and the `Minimum Access - API Only Integrations` profile, so the user can't log in through the browser.
- Assign only what the test needs: the Tableau Next and Data Cloud permission set licenses, and the Tableau Next Platform Analyst and Data Cloud Architect permission sets. In some orgs the Platform Analyst permission set is named Tableau Unmetered Platform Analyst. Platform Analyst lets the user create the run's workspaces.
- Don't share other workspaces with the user. Check that it can't see any, for example through a group a workspace is shared with.

CI logs in with the JWT bearer flow. For each org:

1. Create a key pair outside the repository, for example `openssl req -x509 -newkey rsa:2048 -nodes -days 730 -keyout <org>.key -out <org>.crt -subj "/CN=<name>"`.
2. In the org, create an External Client App with OAuth enabled and the `api` and `refresh_token` scopes. Enable the JWT Bearer Flow and upload the `.crt` file. The callback URL isn't used; `http://localhost:1717/OauthRedirect` works. Under Policies, set Permitted Users to "Admin approved users are pre-authorized", and select the integration user's profile or a permission set it has.
3. Check the login: `sf org login jwt --username <integration-username> --client-id <consumer-key> --jwt-key-file <org>.key --instance-url <org-my-domain-url> --alias <alias>`.

The workflow reads these repository secrets, where `<ORG>` is `TEST2` (the Test2 org, the source) or `TEST1` (the Test1 org, the target). The username and URL are secrets too, so the run logs don't show them:

| Name                    | Value                                  |
| ----------------------- | -------------------------------------- |
| `TN_<ORG>_JWT_KEY`      | The contents of the `.key` file        |
| `TN_<ORG>_CLIENT_ID`    | The External Client App's consumer key |
| `TN_<ORG>_USERNAME`     | The integration user's username        |
| `TN_<ORG>_INSTANCE_URL` | The org's My Domain URL                |

When all the login settings are present, the test logs in to both orgs inside the test session's home directory, and doesn't use your logins. Never commit a key or a consumer key. If a key leaks, delete the certificate from the External Client App and replace the key pair.

#### Debugging

- `TESTKIT_SAVE_ARTIFACTS=true` keeps the `test_session_*` directory, which holds the export files. The test still deletes the dashboards it created.
- `DEBUG=testkit:*` logs each command the testkit runs, and its options.

## Debugging

Refer to the [Salesforce CLI Plugin Developer Guide](https://developer.salesforce.com/docs/platform/salesforce-cli-plugin/guide/debug-plugin.html) for debugging tips.

## Useful Yarn Commands

- `yarn build` — Compile the TypeScript source
- `yarn build --watch` — Recompile automatically on file changes
- `yarn test` — Run unit tests
- `yarn test:nuts` — Run integration tests (NUTs)
- `yarn lint` — Run the linter
