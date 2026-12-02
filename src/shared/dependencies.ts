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
import { TableauAssetType, Dependency, isRecord } from './bundle.js';

type Json = Record<string, unknown>;

export type DependencyScan = { dependencies: Dependency[]; warnings: string[] };

/**
 * What an asset needs to already exist in the target org, read from its GET (output) representation:
 * a visualization needs its semantic model; a dashboard needs the visualizations its widgets show.
 */
export function findDependencies(type: TableauAssetType, output: Json): DependencyScan {
  return type === 'Visualization' ? vizDependencies(output) : dashboardDependencies(output);
}

function vizDependencies(output: Json): DependencyScan {
  const dataSource = output.dataSource;
  if (!isRecord(dataSource)) {
    return { dependencies: [], warnings: ['The visualization has no data source.'] };
  }
  const name = nameOf(dataSource);
  if (dataSource.type === 'SemanticModel' && name) {
    return { dependencies: [{ type: 'SemanticModel', name }], warnings: [] };
  }
  return { dependencies: [], warnings: [`Unrecognized data source type "${String(dataSource.type)}".`] };
}

/** The API name of a {name, ...} reference, if it has one. */
function nameOf(ref: unknown): string | undefined {
  return isRecord(ref) && typeof ref.name === 'string' && ref.name.length > 0 ? ref.name : undefined;
}

/** The object-valued entries of a map such as `widgets` or `dynamicTokens`; anything else yields none. */
function records(map: unknown): Json[] {
  return isRecord(map) ? Object.values(map).filter(isRecord) : [];
}

/**
 * What a dashboard widget's `source` points at. Keyed on the widget type (lowercase in the API, e.g.
 * "visualization") because the input form of a source is just {id, name}.
 */
export function widgetSourceType(widget: Json): Dependency['type'] | undefined {
  switch (String(widget.type).toLowerCase()) {
    case 'visualization':
      return 'Visualization';
    case 'filter':
    case 'parameter':
      return 'SemanticModel';
    default:
      return undefined;
  }
}

/**
 * Visualization widgets point at a viz. Filter and parameter widgets, and the dynamicTokens on parameter
 * and text widgets, bind straight to a semantic model (same rules as tableau-next-metadata-copy's
 * dashboard-mapper).
 */
function dashboardDependencies(output: Json): DependencyScan {
  const found = new Map<string, Dependency>();
  const add = (type: Dependency['type'], name: string): void => {
    found.set(`${type}:${name}`, { type, name });
  };
  const warnings: string[] = [];
  if (output.widgets !== undefined && !isRecord(output.widgets)) {
    warnings.push("The dashboard's widgets are not in the expected format; dependencies could not be checked.");
  }

  for (const widget of records(output.widgets)) {
    const sourceName = nameOf(widget.source);
    if (sourceName) {
      const kind = widgetSourceType(widget);
      if (kind) {
        add(kind, sourceName);
      } else {
        warnings.push(
          `Widget "${String(widget.name)}" (${String(widget.type)}) has a source that is not checked in the target org.`
        );
      }
    }
    for (const token of records(widget.dynamicTokens)) {
      const tokenSourceName = nameOf(token.source);
      if (tokenSourceName) {
        add('SemanticModel', tokenSourceName);
      }
    }
  }
  return { dependencies: [...found.values()], warnings };
}
