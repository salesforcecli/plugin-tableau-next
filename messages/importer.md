# error.DataAppImportUnsupported

This file contains Data Apps, which this version of the plugin can't import, so nothing was written:
%s

# error.DataAppImportUnsupported.actions

- Export again without the Data Apps. For a workspace, name its assets with --dashboard, --visualization and --semantic-model instead of --workspace.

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

# partialImport.semanticModelsReplaced

The updated semantic models were replaced in full: definitions in the target org that aren't in the file were removed.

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

# error.DataObjectLookupFailed

Could not look up %s %s in the target org.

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
