# summary

Import Tableau Next dashboards, visualizations, and semantic models from an export file into an org.

# description

Sends the file to the target org's Tableau Next metadata import API, which checks it, imports the assets in dependency order (semantic models, then visualizations, then dashboards), links each to what it depends on, and reports the result of each asset. The command waits for the import to finish. It needs a target org on release 264.17 or later with the metadata import API enabled; for older orgs, use the previous major version of this plugin (sf plugins install @salesforce/plugin-tableau-next@1).

Before sending, the command checks the file's size, the target org's release, that the target org's version can accept the file, and that the destination workspace exists. The export zip is sent as it is.

The server creates the file's assets in the destination workspace. If any asset in the file already exists there, the import stops before writing anything and lists them; pass --overwrite to update them instead (conflict mode Upsert). API names are unique across the org, so an existing asset must have been created in the destination workspace; if it was created in another workspace the import stops before writing anything, even with --overwrite. Use --dry-run to validate the import without writing anything (the server reports what it would create or update).

The server imports one file per user at a time: if another import of yours is still running, the command stops with the server's message; run it again when the other import has finished. An import that doesn't end within 10 minutes stops waiting and reports the job id; it may still finish in the target org.

Assets are saved one at a time. If an asset fails, the import stops and the error lists each asset in the file: saved (created or updated, with its id), failed, or not attempted (with --json, in the error's data as "saved" and "notSaved"). Nothing is rolled back. If some assets were saved, the command exits with code 68 (partial success) instead of 1. To retry, fix the cause and run the same command again with --overwrite, since the saved assets now exist; run it with --dry-run first to see what it will create and update.

# examples

- Preview an import into production:

  <%= config.bin %> <%= command.id %> --target-org my-prod --destination-workspace Sales --file export_20261008T221500Z.zip --dry-run

- Preview an import that updates assets already in the workspace (without --overwrite, the dry run fails on them):

  <%= config.bin %> <%= command.id %> --target-org my-prod --destination-workspace Sales --file export_20261008T221500Z.zip --dry-run --overwrite

- Import, overwriting the assets that already exist:

  <%= config.bin %> <%= command.id %> --target-org my-prod --destination-workspace Sales --file export_20261008T221500Z.zip --overwrite

# flags.destination-workspace.summary

API name or ID of the workspace to import into. It must already exist.

# flags.file.summary

Export file created by "tableau-next export" (a .zip).

# flags.api-version.summary

Override the API version used for API requests made by this command.

# flags.api-version.description

Used for the checks import makes in the target org. Assets are written at the version the export file was read at, so this can't be lower than that version.

# flags.dry-run.summary

Check everything and report what would be created or updated, without writing. Fails if an asset already exists, unless --overwrite is passed; add --overwrite to preview updates.

# flags.overwrite.summary

Update assets that already exist in the destination workspace. Without it, the import fails if any of them exists.

# flags.apply-shares.summary

Apply the shares carried in the file to the assets the import creates. Has no effect on assets being updated.

# progress.checking

Checking the target org

# info.jobId

Import job id: %s

# info.dryRun

Dry run: nothing was written. Run the same command without --dry-run to import.
