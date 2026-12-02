/*
 * Copyright 2025, Salesforce, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { expect } from 'chai';
import type { TableauNextExportResult } from '../../../src/commands/tableau-next/export.js';
import { type Bundle, readBundle } from '../../../src/shared/bundle.js';
import { type Created, describeWithOrgs, OrgSession, readFixture, uniqueName } from '../../shared/orgSession.js';

// Builds the Superstore assets in the source org: a semantic model, four visualizations on it, a two-page
// dashboard that shows all four with a text header, a region filter, two metric cards, two parameter controls
// (one with a query token) and a button that opens the second page, and a second dashboard that shows the trend
// visualization too. One visualization has a click action that opens a URL. Exports both dashboards with their
// dependencies, imports them into the target org, and checks each visualization and the semantic model are
// created once, the dashboards show the new visualizations, the visualizations, the filter, the parameter
// controls and the token read the new model, and the click action and the button come across. Then deletes all
// fourteen copies. Both orgs need the Superstore_Orders, Superstore_Returns and Superstore_People
// data model objects; without them the suite skips.
const DATA_MODEL_OBJECTS = ['Superstore_Orders__dlm', 'Superstore_Returns__dlm', 'Superstore_People__dlm'];

type Reference = { id?: string; name?: string };
type Token = { source?: Reference; tokenSpec?: { fieldName?: string } };
type Action = { actionType?: string; parameters?: { destination?: { type?: string; target?: string } } };
type Widget = {
  type?: string;
  source?: Reference;
  actions?: Action[];
  dynamicTokens?: Record<string, Token>;
  parameters?: { metricOption?: { sdmApiName?: string }; parameterName?: string };
};
type Interaction = { actionType?: string; parameters?: { field?: string; destination?: { type?: string } } };
type Page = { label?: string; widgets?: Array<{ name?: string }> };
type DashboardDefinition = { layouts?: Array<{ pages?: Page[] }>; widgets?: Record<string, Widget> };

/** The keys of round-trip-superstore-visualizations.json, and the placeholder names the dashboard uses for them. */
const VISUALIZATIONS = {
  trend: 'NUT_Superstore_Trend',
  subCategory: 'NUT_Superstore_Sub_Category',
  manager: 'NUT_Superstore_Manager',
  returns: 'NUT_Superstore_Returns',
} as const;
type VisualizationKey = keyof typeof VISUALIZATIONS;
const VISUALIZATION_KEYS = Object.keys(VISUALIZATIONS) as VisualizationKey[];
/** The fixture's placeholder for the semantic model, in the filter, metric and parameter widgets and the token. */
const MODEL_PLACEHOLDER = 'NUT_RoundTrip_SDM';

describeWithOrgs('tableau-next shared visualization round trip NUTs', () => {
  const orgs = new OrgSession();
  const { sourceOrg, sourceWorkspace, targetOrg } = orgs;
  const model = uniqueName('NUT_Shared_SDM');
  const visualizations = Object.fromEntries(
    VISUALIZATION_KEYS.map((key) => [key, uniqueName(`NUT_Shared_Viz_${key}`)])
  ) as Record<VisualizationKey, string>;
  const vizNames = VISUALIZATION_KEYS.map((key) => visualizations[key]);
  /** The Superstore dashboard, then a dashboard that shows only the trend visualization. */
  const [superstore, trendOnly] = [uniqueName('NUT_Shared_D1'), uniqueName('NUT_Shared_D2')];
  const dashboards = [superstore, trendOnly];
  const modelIn = (org: string): Created => ({
    org,
    what: `semantic model ${model}`,
    path: `/ssot/semantic/models/${model}`,
    deletePath: (id) => `/ssot/semantic/models/${id}`,
  });
  const visualizationIn = (org: string, name: string): Created => ({
    org,
    what: `visualization ${name}`,
    path: `/tableau/visualizations/${name}`,
    deletePath: (id) => `/tableau/visualizations/${id}`,
  });
  const dashboardIn = (org: string, name: string): Created => ({
    org,
    what: `dashboard ${name}`,
    path: `/tableau/dashboards/${name}`,
    deletePath: (id) => `/tableau/dashboards/${id}`,
  });
  const allIn = (org: string): Created[] => [
    modelIn(org),
    ...vizNames.map((name) => visualizationIn(org, name)),
    ...dashboards.map((name) => dashboardIn(org, name)),
  ];
  /** Everything in the file, in the server's order. Import sorts it by type, keeping that order within a type. */
  const expected = [
    { type: 'SemanticModel', name: model },
    ...vizNames.map((name) => ({ type: 'Visualization', name })),
    ...dashboards.map((name) => ({ type: 'Dashboard', name })),
  ];
  const typeOrder = expected.map(({ type }) => type);
  let exported: TableauNextExportResult;

  const widgetsOf = (definition: DashboardDefinition, type: string): Widget[] =>
    Object.values(definition.widgets ?? {}).filter((widget) => String(widget.type).toLowerCase() === type);
  const sourceNames = (definition: DashboardDefinition, type: string): Array<string | undefined> =>
    widgetsOf(definition, type).map((widget) => widget.source?.name);
  const tokensOf = (definition: DashboardDefinition): Token[] =>
    Object.values(definition.widgets ?? {}).flatMap((widget) => Object.values(widget.dynamicTokens ?? {}));
  const tokenSourceNames = (definition: DashboardDefinition): Array<string | undefined> =>
    tokensOf(definition).map((token) => token.source?.name);
  const buttonTargets = (definition: DashboardDefinition): Array<string | undefined> =>
    widgetsOf(definition, 'button').flatMap((widget) =>
      (widget.actions ?? []).map((action) => action.parameters?.destination?.target)
    );
  /** The click actions, with the field they're on. The field is JSON text, which the export decodes. */
  const clickActions = (
    interactions: Interaction[] | undefined
  ): Array<{ actionType?: string; destination?: string; fieldName?: string }> =>
    (interactions ?? []).map((interaction) => ({
      actionType: interaction.actionType,
      destination: interaction.parameters?.destination?.type,
      fieldName: (JSON.parse(String(interaction.parameters?.field)) as { fieldName?: string }).fieldName,
    }));

  /** Reads a visualization's click actions from an org, which returns the field as HTML-escaped JSON text. */
  const clickActionsIn = async (
    org: string,
    name: string
  ): ReturnType<typeof clickActions> extends infer R ? Promise<R> : never => {
    const { interactions } = (await orgs.get(org, `/tableau/visualizations/${name}`)).body as {
      interactions?: Interaction[];
    };
    return clickActions(
      (interactions ?? []).map((interaction) => ({
        ...interaction,
        parameters: { ...interaction.parameters, field: String(interaction.parameters?.field).replace(/&quot;/g, '"') },
      }))
    );
  };

  /** Checks the parameter controls and the query token read the model, and the button opens the second page. */
  const expectControlsOnModel = (imported: DashboardDefinition, modelId: string | undefined): void => {
    for (const parameter of widgetsOf(imported, 'parameter')) {
      expect(parameter.source, `${String(parameter.parameters?.parameterName)} control`).to.include({
        name: model,
        id: modelId,
      });
    }
    expect(widgetsOf(imported, 'parameter').map((widget) => widget.parameters?.parameterName)).to.have.members([
      'Top_N',
      'Region_Choice',
    ]);
    const tokens = tokensOf(imported);
    expect(tokens, 'query tokens').to.have.length(1);
    expect(tokens[0].source, 'query token').to.include({ name: model, id: modelId });
    expect(buttonTargets(imported)).to.deep.equal(['page_2']);
  };

  before(async function () {
    await orgs.start();
    await orgs.requireDataModelObjects(this, DATA_MODEL_OBJECTS);
    await orgs.probeExport(this, `--dashboard ${dashboards[0]}`);
    for (const asset of allIn(targetOrg)) {
      // eslint-disable-next-line no-await-in-loop
      const existing = await orgs.find(targetOrg, asset.what, asset.path);
      expect(existing, `${asset.what} already exists in ${targetOrg}`).to.equal(undefined);
    }

    await orgs.create(modelIn(sourceOrg), '/ssot/semantic/models?allowUnmapped=true&allowExternalDefinitions=true', {
      ...readFixture('round-trip-semantic-model.json'),
      apiName: model,
    });
    const vizFixtures = readFixture('round-trip-superstore-visualizations.json') as Record<
      VisualizationKey,
      Record<string, unknown>
    >;
    for (const key of VISUALIZATION_KEYS) {
      const name = visualizations[key];
      // eslint-disable-next-line no-await-in-loop
      await orgs.create(visualizationIn(sourceOrg, name), '/tableau/visualizations', {
        ...vizFixtures[key],
        name,
        dataSource: { name: model, type: 'SemanticModel' },
        workspace: { name: sourceWorkspace },
        view: { ...(vizFixtures[key].view as object), name: `${name}_default` },
      });
    }

    // Swap the fixture's placeholder names for this run's.
    const byPlaceholder = new Map<string, string>(
      VISUALIZATION_KEYS.map((key) => [VISUALIZATIONS[key], visualizations[key]])
    );
    byPlaceholder.set(MODEL_PLACEHOLDER, model);
    const renamed = (widgets: Record<string, Widget>): Record<string, Widget> =>
      Object.fromEntries(
        Object.entries(widgets).map(([key, widget]) => {
          const metricOption = widget.parameters?.metricOption;
          return [
            key,
            {
              ...widget,
              ...(widget.source?.name && byPlaceholder.has(widget.source.name)
                ? { source: { name: byPlaceholder.get(widget.source.name) } }
                : {}),
              ...(metricOption?.sdmApiName === MODEL_PLACEHOLDER
                ? { parameters: { ...widget.parameters, metricOption: { ...metricOption, sdmApiName: model } } }
                : {}),
              ...(widget.dynamicTokens
                ? {
                    dynamicTokens: Object.fromEntries(
                      Object.entries(widget.dynamicTokens).map(([name, token]) => [
                        name,
                        token.source?.name === MODEL_PLACEHOLDER ? { ...token, source: { name: model } } : token,
                      ])
                    ),
                  }
                : {}),
            },
          ];
        })
      );
    const superstoreFixture = readFixture('round-trip-superstore-dashboard.json') as DashboardDefinition;
    const trendFixture = readFixture('round-trip-viz-dashboard.json') as DashboardDefinition;
    for (const [name, fixture, widgets] of [
      [superstore, superstoreFixture, renamed(superstoreFixture.widgets ?? {})],
      [
        trendOnly,
        trendFixture,
        Object.fromEntries(
          Object.entries(trendFixture.widgets ?? {}).map(([key, widget]) => [
            key,
            { ...widget, source: { name: visualizations.trend } },
          ])
        ),
      ],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop
      await orgs.create(dashboardIn(sourceOrg, name), '/tableau/dashboards', {
        ...fixture,
        name,
        label: name,
        workspaceIdOrApiName: sourceWorkspace,
        widgets,
      });
    }
  });

  after(() => orgs.cleanUp());

  it('exports both dashboards with one copy of each visualization and the semantic model', async () => {
    const output = await orgs.export(
      'export',
      `${dashboards.map((d) => `--dashboard ${d}`).join(' ')} --with-dependencies`
    );
    expect(output.shellOutput.code, `export failed: ${String(output.jsonOutput?.message)}`).to.equal(0);
    exported = output.jsonOutput?.result as TableauNextExportResult;
    expect(exported.requested).to.deep.equal(dashboards.map((name) => ({ type: 'Dashboard', name })));
    expect(exported.assets).to.have.deep.members(expected);
    expect(exported.dependencies).to.deep.equal([]);

    const bundle: Bundle = await readBundle(exported.path);
    expect(bundle.assets.map(({ type, name }) => ({ type, name }))).to.have.deep.members(expected);
    const definitionOf = (name: string): DashboardDefinition =>
      bundle.assets.find((asset) => asset.name === name)?.definition as DashboardDefinition;

    const superstoreAsset = bundle.assets.find((asset) => asset.name === superstore);
    for (const name of vizNames) {
      expect(superstoreAsset?.dependencies, superstore).to.deep.include({ type: 'Visualization', name });
    }
    expect(superstoreAsset?.dependencies, superstore).to.deep.include({ type: 'SemanticModel', name: model });
    expect(sourceNames(definitionOf(superstore), 'visualization')).to.have.members(vizNames);
    expect(sourceNames(definitionOf(superstore), 'filter')).to.deep.equal([model]);
    expect(sourceNames(definitionOf(superstore), 'metric')).to.have.members(['Total_Sales', 'Total_Profit']);
    expect(widgetsOf(definitionOf(superstore), 'text')).to.have.length(1);
    expect(sourceNames(definitionOf(superstore), 'parameter')).to.deep.equal([model, model]);
    expect(tokenSourceNames(definitionOf(superstore))).to.deep.equal([model]);
    expect(buttonTargets(definitionOf(superstore))).to.deep.equal(['page_2']);
    const subCategory = bundle.assets.find((asset) => asset.name === visualizations.subCategory)?.definition as {
      interactions?: Interaction[];
    };
    expect(clickActions(subCategory.interactions), visualizations.subCategory).to.deep.equal([
      { actionType: 'navigate', destination: 'url', fieldName: 'Sub_Category' },
    ]);
    expect(sourceNames(definitionOf(trendOnly), 'visualization')).to.deep.equal([visualizations.trend]);
  });

  it('previews the import into the target org without writing', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    const result = orgs.import(exported.path, true);
    expect(result?.dryRun).to.equal(true);
    expect(result?.assets).to.have.deep.members(expected.map((asset) => ({ ...asset, action: 'would-create' })));
    expect(result?.assets.map(({ type }) => type)).to.deep.equal(typeOrder);
    expect(await orgs.find(targetOrg, `semantic model ${model}`, `/ssot/semantic/models/${model}`)).to.equal(undefined);
  });

  it('imports each visualization once and points both dashboards at them', async () => {
    expect(exported, 'export failed').to.not.equal(undefined);
    orgs.expectCreated(...allIn(targetOrg));
    const result = orgs.import(exported.path, false);
    expect(result?.dryRun).to.equal(false);
    expect(result?.assets.map(({ type, name, action }) => ({ type, name, action }))).to.have.deep.members(
      expected.map((asset) => ({ ...asset, action: 'created' }))
    );
    expect(result?.assets.map(({ type }) => type)).to.deep.equal(typeOrder);
    const ids = new Map((result?.assets ?? []).map((asset) => [asset.name, String(asset.id)]));
    const usage = await orgs.destinationUsage();
    for (const [name, id] of ids) {
      expect(usage.get(id), `${name} in the destination workspace`).to.equal('Created');
    }

    // Read the new copies as the target org stores them: the references hold the new ids.
    for (const name of vizNames) {
      // eslint-disable-next-line no-await-in-loop
      const viz = (await orgs.get(targetOrg, `/tableau/visualizations/${name}`)).body as {
        id?: string;
        dataSource?: Reference;
      };
      expect(viz.id, name).to.equal(ids.get(name));
      expect(viz.dataSource, name).to.include({ name: model, id: ids.get(model) });
    }
    expect(await clickActionsIn(targetOrg, visualizations.subCategory), visualizations.subCategory).to.deep.equal([
      { actionType: 'navigate', destination: 'url', fieldName: 'Sub_Category' },
    ]);

    const readDashboard = async (name: string): Promise<DashboardDefinition> =>
      (await orgs.get(targetOrg, `/tableau/dashboards/${name}`)).body as DashboardDefinition;
    const imported = await readDashboard(superstore);
    const vizWidgets = widgetsOf(imported, 'visualization');
    expect(vizWidgets.map((widget) => widget.source?.name)).to.have.members(vizNames);
    for (const widget of vizWidgets) {
      expect(widget.source?.id, widget.source?.name).to.equal(ids.get(String(widget.source?.name)));
    }
    const [filter] = widgetsOf(imported, 'filter');
    expect(filter?.source, 'region filter').to.include({ name: model, id: ids.get(model) });
    for (const metric of widgetsOf(imported, 'metric')) {
      expect(metric.parameters?.metricOption?.sdmApiName, metric.source?.name).to.equal(model);
    }
    expectControlsOnModel(imported, ids.get(model));
    expect(imported.layouts?.[0]?.pages?.map((page) => page.label)).to.deep.equal(['Overview', 'Details']);

    const trendWidgets = widgetsOf(await readDashboard(trendOnly), 'visualization');
    expect(trendWidgets, trendOnly).to.have.length(1);
    expect(trendWidgets[0].source, trendOnly).to.include({
      name: visualizations.trend,
      id: ids.get(visualizations.trend),
    });
  });
});
