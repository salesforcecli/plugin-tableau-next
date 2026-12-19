# error.WorkspaceNotFound

Workspace "%s" was not found in the target org. Create it first, then run the import again.

# error.AssetsExist

These already exist in workspace "%s" in the target org, so nothing was written:
%s

# error.AssetsExist.actions

- Run the import again with --overwrite to update them.
- Or, for a dashboard or visualization export, export again without --with-dependencies to keep the target's copy of what it depends on; the import then links to that copy. (A --workspace export always includes them.)

# error.WorkspaceAccessDenied

You don't have access to workspace "%s" in the target org.

# error.WorkspaceAccessDenied.actions

- Ask the workspace owner to share it with you as Editor.

# partialImport.saved

Saved before the failure:

# partialImport.notSaved

Not saved:

# partialImport.none

(nothing)

# partialImport.failed

%s failed

# partialImport.notAttempted

%s not attempted

# partialImport.mixedVersions

The updated assets now have the file's version. The ones not saved are unchanged: those that already existed keep their previous version, which may not work with what was just updated, until you run the import again.

# partialImport.rerun

Fix the cause, then run the same import again: the assets already saved are found in the destination workspace and updated in place, not created again, and the rest are created or updated. Pass --overwrite, since the saved ones now exist, or --dry-run first to preview.

# error.AccessDenied

You don't have permission to %s in the target org: %s.%s

# error.AccessDenied.actions

- Ask an admin for the Tableau permissions to edit workspaces and to create and edit visualizations and dashboards, and for Editor access on the destination workspace.

# error.SemanticModelAccessDenied

You don't have permission to %s in the target org: %s.%s

# error.SemanticModelAccessDenied.actions

- Ask an admin for Create and Edit on the Semantic Models object (for example in a permission set), and for Editor access on the destination workspace.

# error.ImportFailed

Could not %s: %s.%s

# info.jobId

Import job id: %s

# error.ImportFailedNoReason

Could not %s. The import API did not say why. The asset probably already exists in the target org (possibly in another workspace), or something it depends on is missing there.

# error.ImportFailedNoReason.actions

- Run the same command again with --dry-run --overwrite. If the asset exists in the destination workspace, the dry run shows it as would-update, and you can run it without --dry-run to update it.
- API names are unique across the org. If the asset is in another workspace, import into that workspace, or rename the asset in the source org.
- If it is not that, check that what the asset depends on (visualizations, semantic models) exists in the target org, or export with --with-dependencies.

# error.ImportFailedNoReason.readJob

To see the job as the API reports it, read GET /services/data/v%s/app-assets/action/metadata-import/%s

# error.AssetInOtherWorkspace

These already exist in another workspace, so they can't be imported into "%s":
%s
API names are unique across the org. Import into the workspace they were created in, or rename them in the source org first.

# error.ApiVersionBelowFile

--api-version %s is lower than the version the export file was read at (%s), so the file can't be written with it.

# error.ApiVersionBelowFile.actions

- Pass --api-version %s or later.
- Or export again with --target-version %s, so the file is read at that version.

# error.TargetVersionTooLow

The export file is at version %s, but the target org is at %s. Export again with --target-org pointing at this org.

# error.MissingDependencies

These dependencies are missing from the target org:
%s
Copy them to the target org first, using the same API names.

# error.MissingDataObjects

The semantic models read these Data 360 tables, which are missing from the target org:
%s
Create them in the target org first, with the same developer names.

# error.DataspaceMismatch

The semantic models need these dataspaces in the target org:
%s
Create the dataspace in the target org with the same name and prefix, and give yourself access to it.

# error.MissingReferencedAssets

The exported workspace references these assets, which are missing from the target org, or you can't see them:
%s
Create them in the target org first, with the same API names, or share them with you. The import adds them to the workspace as Referenced.

# progress.starting

Sending the file to the target org

# progress.job

Import job %s (%s): %s of %s asset(s) done

# error.ApiVersionTooLow

--api-version %s is too low for import. The metadata import API needs %s or later.

# error.ApiVersionTooLow.actions

- Pass --api-version %s or later, or leave it out.

# error.ImportFileTooLarge

The file is too large to import: %s. The import API accepts at most %s MB and %s assets.

# error.ImportFileTooLarge.actions

- Export fewer assets, for example one dashboard without --with-dependencies, and import them in several steps.

# error.ImportLimitExceeded

The import API refused to start the import: %s.

# error.ImportLimitExceeded.actions

- If you have another import running in the target org, wait for it to finish, then run this one again.
- If the message names an org-wide limit, try again later or ask an admin of the target org.

# error.ImportTimeout

Import job %s did not finish within %s minutes. It may still be running in the target org.

# error.ImportTimeout.actions

- Check the assets in the destination workspace before running the import again.

# error.ImportPollFailed

Lost track of import job %s: %s. It may still be running in the target org.

# error.ImportPollFailed.actions

- Check the assets in the destination workspace before running the import again.

# error.UnexpectedImportResponse

The import API's answer wasn't what the plugin expects: %s.

# error.ImportApiMissing

Target org %s doesn't have the Tableau Next metadata import API.

# error.ImportApiMissing.actions

- Import needs release 264.17 or later. For an older org, install the previous major version of this plugin: sf plugins install @salesforce/plugin-tableau-next@1

# error.ImportNotEnabled

The Tableau Next metadata import API isn't enabled in target org %s.

# error.ImportNotEnabled.actions

- Contact Salesforce Support to have it enabled for the org, or use the previous major version of this plugin: sf plugins install @salesforce/plugin-tableau-next@1

# error.ImportResourceNotFound

The import API couldn't find what it needs: %s.

# error.ImportNotImplemented

The target org can't import this yet: %s.

# error.ImportRejected

The target org rejected the file: %s

# error.TableauNotEnabled

Tableau Next isn't enabled in target org %s.
