# summary

Import Tableau Next dashboards, visualizations, and semantic models from an export file into an org.

# description

Creates the file's assets in the destination workspace (with --overwrite, updating those that already exist there). Before writing anything, checks that the target org's version can accept the file, that the workspace exists, and that everything the assets depend on (semantic models, visualizations) exists under the same API names.

Assets in the file are imported in order: semantic models (base models first), then visualizations, then dashboards. Each one is linked to the assets saved before it, so what the file carries doesn't need to exist in the target org beforehand. A semantic model is created, or replaced in full if it already exists; definitions missing from the file are removed from the target model. The model's allowUnmapped setting is taken from the file; when the file doesn't carry it, the model is saved with allowUnmapped true.

If any asset in the file already exists in the destination workspace, the import stops before writing anything and lists them; pass --overwrite to update them instead. API names are unique across the org, so an existing asset must have been created in the destination workspace; if it was created in another workspace the import stops before writing anything, even with --overwrite. The semantic models and visualizations it depends on may be in any workspace. Use --dry-run to check everything without writing anything: with --overwrite it reports what would be created or updated, without it it fails the same way if an asset already exists.

If the file came from a workspace, it also lists the assets the workspace only references. They must already exist in the target org: if any is missing (or you can't see it) the import stops before writing anything, even with --dry-run, and lists every one. After the assets are saved, each is added to the destination workspace as Referenced (action "referenced"); one the workspace already has, as Referenced or Created, is left as it is ("already-referenced"), so running the import again changes nothing there. With --dry-run the actions are "would-reference" and "already-referenced".

Assets are saved one at a time. If a save fails, the import stops and the error lists each asset in the file: saved (created or updated, with its id), failed, or not attempted (with --json, in the error's data as "saved" and "notSaved"). Nothing is rolled back. If some assets were saved, the command exits with code 68 (partial success) instead of 1.

To retry, fix the cause and run the same command again with --overwrite: the saved assets are now in the destination workspace, so without it the import stops before writing anything. The retry updates the saved assets in place (same ids, no duplicates) and creates or updates the rest. Until it succeeds, the target mixes versions: what was saved has the file's version, and what wasn't keeps its previous version. The retry also overwrites any changes made in the target to the saved assets since the failed run. Run it with --dry-run first to see what it will create and update. If you can't fix the cause, the assets created before the failure stay in the workspace; delete them by hand.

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

Export file created by "tableau-next export" (a .zip, or a .json from earlier versions of the plugin).

# flags.api-version.summary

Override the API version used for API requests made by this command.

# flags.api-version.description

Used for the checks import makes in the target org. Assets are written at the version the export file was read at, so this can't be lower than that version.

# flags.dry-run.summary

Check everything and report what would be created or updated, without writing. Fails if an asset already exists, unless --overwrite is passed; add --overwrite to preview updates.

# flags.overwrite.summary

Update assets that already exist in the destination workspace. Without it, the import fails if any of them exists.

# progress.checking

Checking the target org

# warning.semanticModelsReplaced

These semantic models were replaced in full; definitions in the target org that aren't in the file were removed: %s

# warning.semanticModelsWouldBeReplaced

These semantic models would be replaced in full; definitions in the target org that aren't in the file would be removed: %s

# info.dryRun

Dry run: nothing was written. Run the same command without --dry-run to import.
