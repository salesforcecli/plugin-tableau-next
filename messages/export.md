# summary

Export Tableau Next dashboards, visualizations, semantic models, or a workspace to one file, ready to import into another org.

# description

Exports the assets with one call to the source org's Tableau Next metadata export API (release 264 or later), at a version the target org can accept: the lower of the source and target release versions (for example 68.07 vs 68.00 exports at 68.00). Pass --target-org to look up the target version, or --target-version if you can't log in to the target org.

Writes the zip file the export API returns, unchanged, as `export_<UTC yyyyMMdd'T'HHmmss'Z'>.zip` (with `-1`, `-2`... added if that file already exists). It holds a manifest and, for each asset, its create body and what it depends on. Anything the file's assets depend on that isn't in the file (a visualization's semantic model, a dashboard's visualizations and semantic models, or the base models a semantic model extends) must already exist in the target org; import checks these before writing anything.

Name what to export with at least one asset flag: either --workspace on its own, or any of --dashboard, --visualization, --semantic-model, and --data-app. Pass those four as many times as you like, and combine them: every asset named goes into the same call and the same file, up to 200 assets including dependencies.

With --with-dependencies, what the assets depend on is exported into the same file too, recursively: a dashboard's visualizations, the semantic models they use and the base models those extend. One import then brings them all and links them together. Models in any dataspace can be exported; the target org needs a dataspace with the same name and prefix. Partial models can't be exported.

With --workspace, the file holds the dashboards, visualizations, and semantic models the workspace created, and what they depend on. Assets the workspace only references belong to another workspace, so they aren't exported, but the file lists them and the target org must already have them: import adds each to the destination workspace as Referenced. Import the file with --destination-workspace; the workspace must already exist in the target org.

A Data App is exported from its latest published version, as its source files; drafts aren't copied. Apps with SQL or SObject sources can't be exported. Importing a Data App isn't supported by this plugin yet.

# examples

- Export a dashboard from a sandbox for import into production:

  <%= config.bin %> <%= command.id %> --source-org my-sbx --target-org my-prod --dashboard Superstore_Dashboard

- Export a visualization for a target org at version 68.00, into the exports folder:

  <%= config.bin %> <%= command.id %> --source-org my-sbx --target-version 68.0 --visualization Sales_By_Category --output-dir exports

- Export a dashboard together with its visualizations and semantic models:

  <%= config.bin %> <%= command.id %> --source-org my-sbx --target-org my-prod --dashboard Superstore_Dashboard --with-dependencies

- Export two dashboards and a visualization into one file, with what they depend on:

  <%= config.bin %> <%= command.id %> --source-org my-sbx --target-org my-prod --dashboard Sales_Dashboard --dashboard Service_Dashboard --visualization Pipeline_Trend --with-dependencies

- Export one semantic model:

  <%= config.bin %> <%= command.id %> --source-org my-sbx --target-org my-prod --semantic-model Superstore_Sales

- Export a Data App together with its semantic models:

  <%= config.bin %> <%= command.id %> --source-org my-sbx --target-org my-prod --data-app Sales_Insights --with-dependencies

- Export everything a workspace created, with what its assets use:

  <%= config.bin %> <%= command.id %> --source-org my-sbx --target-org my-prod --workspace Sales_Workspace

# flags.source-org.summary

Username or alias of the org to export from.

# flags.target-org.summary

Username or alias of the org you'll import into. Only its version is read; nothing is written to it.

# flags.target-version.summary

Release version of the org you'll import into, for example 68.07 (release 68, patch 7). Use instead of --target-org.

# flags.dashboard.summary

API name of a dashboard to export. Repeat to export several.

# flags.visualization.summary

API name of a visualization to export. Repeat to export several.

# flags.semantic-model.summary

API name of a semantic model to export. Repeat to export several.

# flags.data-app.summary

API name of a Data App to export. Repeat to export several. Exports the published version; drafts aren't copied.

# flags.workspace.summary

API name of the workspace to export. Can't be combined with the other asset flags. The file holds the assets the workspace created, not the workspace itself.

# flags.with-dependencies.summary

Also export what the assets depend on (visualizations, semantic models, base models), into the same file.

# flags.api-version.summary

Override the API version used for API requests made by this command.

# flags.api-version.description

Caps the version export reads at: if it's a lower release than the source and target orgs, the file is read at that release (patch 00), and the export API is called with this version. Must be 68.0 or later, the first API version with the metadata export API.

# flags.output-dir.summary

Directory to write the export file to.

# progress.reading

Reading %s

# success.exported

Exported %s at version %s to %s

# info.included

Also included in the file:

# info.workspaceAssets

The workspace's assets in the file:

# info.dependencies

The target org must already have:

# error.NoFreeFileName

Couldn't find a free file name for %s after %s tries. Clean up the output directory, or pass another --output-dir.
