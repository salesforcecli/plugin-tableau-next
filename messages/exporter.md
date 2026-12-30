# error.SourceReleaseTooOld

Source org %s is on release %s (API version %s); export needs the metadata export API, which comes with release %s (API version %s) or later.

# action.SourceReleaseTooOld

Export from an org on release %s or later. Run "sf org display --target-org %s" to see the org's API version.

# error.ApiVersionTooLow

--api-version %s is too low for export: the metadata export API needs API version %s (release %s) or later.

# error.ApiVersionTooLow.actions

- Pass --api-version %s or later, or leave it out to use the source org's version.

# error.NothingToExport

Workspace %s has no assets of its own to export.

# error.NothingToExport.actions

- Assets a workspace only references are exported from the workspace that created them. The file lists them, and the target org must already have them.

# error.WorkspaceWithOtherAssets

--workspace can't be combined with --dashboard, --visualization, or --semantic-model.

# error.SharesUnsupportedType

--include-shares is only supported for workspaces, dashboards, semantic models, and visualizations.

# error.TooManyRequested

%s assets were requested, but one export can hold at most %s.

# error.TooManyRequested.actions

- Export them in smaller groups, one file each.

# error.TooManyAssets

The export would hold more than %s assets with their dependencies.

# error.TooManyAssets.actions

- Export without --with-dependencies, or export fewer assets at a time.

# error.RecordIdNotApiName

"%s" looks like a record id; export takes the %s API name.

# error.RecordIdNotApiName.actions

- Use the API name, not the record id. Earlier versions of the plugin accepted ids; export now reads assets by API name only.

# error.InvalidApiName

"%s" isn't a valid %s API name.

# error.InvalidApiName.actions

- Use the API name (a letter, then letters, digits or single underscores, up to %s characters), not the label.

# error.ExportApiUnavailable

Source org %s doesn't support Tableau Next export yet.

# error.ExportApiUnavailable.actions

- Export needs release 264 or later with the Tableau Next metadata export API enabled in the source org.

# error.ExportTypeUnsupported

Source org %s can't export %s assets yet.

# error.ExportTypeUnsupported.actions

- If you asked for %s assets, they can't be exported from this org yet. If they were only dependencies, export without --with-dependencies and make sure they already exist in the target org.

# error.WorkspaceExportUnsupported

Source org %s doesn't support workspace export yet. The other asset types can be exported.

# error.WorkspaceExportUnsupported.actions

- Export the workspace's dashboards with --dashboard --with-dependencies instead, and import each file with --destination-workspace.

# error.TargetVersionRejected

The export API of source org %s didn't accept the org's own version: %s

# error.TargetVersionRejected.actions

- Pass --api-version or --target-version with a lower release to read at that release instead.
- If that doesn't help, the org's export API is behind its release; try again after the org is fully upgraded.

# error.TargetVersionNotSupported

The export API of source org %s doesn't support the target version %s: %s

# error.TargetVersionNotSupported.actions

- Pass --target-version (or --api-version) with a release the export API supports, in the form <release>.<two-digit patch>, for example 68.00. Releases from 62.00 up to the source org's own release worked when tried, but the server decides.
- To read at the source org's own release, leave --target-version out.

# error.AssetNotFound

%s

# error.AssetNotFound.actions

- Check the API name, and that you can view the asset in the source org.

# error.TableauNotEnabled

Tableau Next isn't enabled in source org %s.

# error.TableauNotEnabled.actions

- Export from the org where the asset was built.

# error.AccessDenied

%s

# error.AccessDenied.actions

- Ask an admin for the Tableau permission to view this asset in the source org.

# error.PartialSemanticModel

%s

# error.PartialSemanticModel.actions

- Ask for access to the whole semantic model. If --with-dependencies added it, you can also export without that flag; the model must then already exist in the target org.

# error.PartialModel

Semantic model %s is a partial model, which can't be exported.

# error.PartialModel.actions

- Partial semantic models are blocked by the Data Kit export too.

# error.VersionNotSupported

%s

# error.VersionNotSupported.actions

- Wait until the target org is upgraded, then export again.

# error.ExportFailed

Export from source org %s failed: %s

# error.ExportFailed.actions

- Run again with SF_LOG_LEVEL=debug and check the sf CLI log for the failed call.

# error.UnexpectedResponse

Unexpected export API response: %s.
