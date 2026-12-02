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
import { Messages } from '@salesforce/core';
import { createNamedError } from './errors.js';
import { Dependency } from './bundle.js';
import { decodeHtmlEntities } from './convert.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('@salesforce/plugin-tableau-next', 'exporter');

// The Connect payloads are large and version-dependent; only the parts we reshape are typed.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return */
type Json = Record<string, any>;

/** 'copy' keeps the value as is (scalars, enums, string lists, maps); a Shape recurses; [Shape] maps a list. */
type Rule = 'copy' | Shape | [Shape];
type Shape = { [key: string]: Rule };

const copy = (...keys: string[]): Shape => Object.fromEntries(keys.map((k) => [k, 'copy']));

const ENTITY = copy('apiName', 'label', 'description', 'externalConnectionApiName', 'externalId');
const FILTER = copy('fieldName', 'operator', 'value', 'values');
const FILTERS: Shape = { filterLogic: 'copy', filters: [FILTER] };
const TABLE_FIELD = copy('tableApiName', 'fieldApiName');
const FIELD_REF: Shape = { tableFieldReference: TABLE_FIELD, calculatedFieldApiName: 'copy' };

const FIELD: Shape = {
  ...ENTITY,
  ...copy('decimalPlace', 'sortOrder', 'displayCategory', 'isVisible', 'externalStorageName', 'externalDataType'),
};
// geoRole is @JsonIgnore on input.
const DIMENSION_BASE: Shape = { ...FIELD, ...copy('dataType', 'semanticDataType') };
const MEASUREMENT_BASE: Shape = {
  ...FIELD,
  ...copy('dataType', 'aggregationType', 'directionality', 'shouldTreatNullsAsZeros', 'semanticDataType', 'sentiment'),
};
const MAPPED = copy('standardDataObjectFieldName', 'customSqlIdentifier', 'semanticOverridePolicyType');
const DIMENSION: Shape = { ...DIMENSION_BASE, ...MAPPED, dataObjectFieldName: 'copy' };
const MEASUREMENT: Shape = { ...MEASUREMENT_BASE, ...MAPPED, ...copy('dataObjectFieldName', 'isAggregatable') };

// The read's `level` is not an input field (input has externalLevel), so it is dropped, as in the Data Kit.
const CALCULATED = {
  ...FILTERS,
  ...copy('expression', 'syntax', 'isOverrideBase', 'isSystemDefinition', 'externalLevel'),
  ...copy('semanticOverridePolicyType', 'isAiDrafted', 'calcType', 'predictionModel'),
};
const CALCULATED_DIMENSION: Shape = { ...DIMENSION_BASE, ...CALCULATED };
const CALCULATED_MEASUREMENT: Shape = { ...MEASUREMENT_BASE, ...CALCULATED, totalAggregationType: 'copy' };

const DATA_OBJECT: Shape = {
  ...ENTITY,
  ...FILTERS,
  ...copy('dataObjectName', 'standardDataObjectName', 'customSqlIdentifier', 'dataObjectType', 'tableType'),
  ...copy('shouldIncludeAllFields', 'logicalViewId', 'autoCreateRowCountSystemCalc', 'primaryNameField'),
  semanticOverridePolicyType: 'copy',
  semanticDimensions: [DIMENSION],
  semanticMeasurements: [MEASUREMENT],
};

const RELATIONSHIP: Shape = {
  ...ENTITY,
  ...copy('leftSemanticDefinitionApiName', 'rightSemanticDefinitionApiName', 'joinType', 'cardinality'),
  ...copy('isEnabled', 'logicalViewId', 'isAiDrafted'),
  criteria: [
    copy('leftSemanticFieldApiName', 'rightSemanticFieldApiName', 'joinOperator', 'leftFieldType', 'rightFieldType'),
  ],
};

const UNION: Shape = {
  ...ENTITY,
  ...copy('scanMinimalTables', 'semanticOverridePolicyType'),
  semanticDataObjects: [DATA_OBJECT],
  semanticCalculatedDimensions: [CALCULATED_DIMENSION],
  semanticCalculatedMeasurements: [CALCULATED_MEASUREMENT],
};

const LOGICAL_VIEW: Shape = {
  ...ENTITY,
  ...FILTERS,
  ...copy('tableType', 'customSQL', 'customSQLV2', 'autoCreateRowCountSystemCalc', 'primaryNameField'),
  ...copy('semanticViewTypeEnum', 'semanticOverridePolicyType'),
  semanticDataObjects: [DATA_OBJECT],
  referenceIntegritySemanticDataObjects: [DATA_OBJECT],
  semanticRelationships: [RELATIONSHIP],
  semanticUnions: [UNION],
};

const PARAMETER: Shape = {
  ...ENTITY,
  ...copy('dataType', 'type', 'defaultValue', 'values', 'minValue', 'maxValue', 'stepSize', 'externalDataType'),
  allowedValues: [copy('displayName', 'value')],
};

const PREDICTION_MODEL: Shape = {
  ...ENTITY,
  modelApiName: 'copy',
  predict: {
    ...copy('maxRecommendations', 'maxTopPredictors'),
    fieldMapping: [{ dataCloudFieldApiName: 'copy', semanticFieldReference: FIELD_REF }],
  },
};

const METRIC: Shape = {
  ...ENTITY,
  ...FILTERS,
  measurementReference: FIELD_REF,
  timeDimensionReference: FIELD_REF,
  additionalDimensions: [FIELD_REF],
  ...copy('timeGrains', 'aggregationType', 'isCumulative', 'isGoalEditingBlocked'),
  ...copy('primaryTimeComparison', 'secondaryTimeComparison', 'semanticOverridePolicyType'),
  insightsSettings: {
    insightsDimensionsReferences: [FIELD_REF],
    identifyingDimension: { identifierDimensionReference: FIELD_REF, namingDimensionReference: FIELD_REF },
    insightTypes: [copy('type', 'enabled')],
    ...copy('pluralNoun', 'singularNoun', 'sentiment'),
    forecastConfiguration: { forecastMeasurementReference: FIELD_REF },
  },
  dataDefinedGoals: [
    {
      ...copy('apiName', 'label', 'operator', 'color', 'minimumDateGranularity', 'aggregation'),
      goalMeasureReference: FIELD_REF,
      timeDimensionReference: FIELD_REF,
    },
  ],
};

const GROUPING: Shape = {
  ...ENTITY,
  ...copy('type', 'externalDataType'),
  fieldReference: FIELD_REF,
  configuration: {
    binDimension: copy('constantBinSize'),
    groupDimension: { ungroupedValuesGroupName: 'copy', groups: [copy('name', 'values')] },
  },
};

const HIERARCHY: Shape = {
  ...ENTITY,
  levels: [copy('definitionType', 'definitionApiName', 'definitionFieldName', 'position')],
};

const EXTERNAL_CONNECTION: Shape = {
  ...ENTITY,
  type: 'copy',
  tableauPublishedDataSource: copy('siteId', 'siteName', 'dataSourceId', 'siteUrl', 'gdotTenantId'),
  externalDatabaseSchema: copy('connectionName', 'connectorSpecificMetadata'),
};

/** SemanticModelInputRepresentation and its parents (SemanticModelPartial…, SemanticEntity…). */
export const INPUT: Shape = {
  ...ENTITY,
  ...copy('dataspace', 'app', 'categories', 'queryUnrelatedDataObjects', 'sourceCreation', 'sourceCreationName'),
  ...copy('businessPreferences', 'agentEnabled', 'workspaceId', 'isAiDrafted', 'isUpsertable'),
  // The read returns {useOrgDefault}; only an explicit currency id is an input.
  currency: copy('id'),
  externalConnections: [EXTERNAL_CONNECTION],
  baseModels: [copy('apiName')],
  semanticDataObjects: [DATA_OBJECT],
  semanticRelationships: [RELATIONSHIP],
  semanticParameters: [PARAMETER],
  semanticCalculatedMeasurements: [CALCULATED_MEASUREMENT],
  semanticCalculatedDimensions: [CALCULATED_DIMENSION],
  semanticPredictionModels: [PREDICTION_MODEL],
  semanticLogicalViews: [LOGICAL_VIEW],
  semanticMetrics: [METRIC],
  semanticGroupings: [GROUPING],
  fieldsOverrides: [copy('entityFqn', 'propertyName', 'propertyOverrideValue')],
  semanticModelFilter: { ...ENTITY, ...FILTERS },
  dimensionHierarchies: [HIERARCHY],
  // Map<String, Map<String, polymorphic value>>, keyed by valueType; kept whole.
  extProperties: copy('properties'),
};

/** Read keys that map to a differently named input key (the @JsonAlias names on the Java class). */
export const SEMANTIC_MODEL_ALIASES: Record<string, string> = {
  semanticDimensionHierarchies: 'dimensionHierarchies',
  modelFilter: 'semanticModelFilter',
};

export function semanticModelToInput(output: Json): Json {
  const name = String(output.apiName ?? '');
  if (output.isPartialSdm === true) {
    throw createNamedError(messages, 'error.PartialModel', 'PartialSemanticModelError', [name]);
  }

  const renamed: Json = { ...output };
  for (const [alias, inputName] of Object.entries(SEMANTIC_MODEL_ALIASES)) {
    if (renamed[inputName] === undefined && renamed[alias] !== undefined) {
      renamed[inputName] = renamed[alias];
    }
  }
  return pick(INPUT, renamed);
}

/** Base models the model extends; they must exist in the target (or be in the same file). */
export function semanticModelDependencies(output: Json): Dependency[] {
  const bases: unknown[] = Array.isArray(output.baseModels) ? output.baseModels : [];
  return bases
    .map((base) => (isObject(base) ? base.apiName : undefined))
    .filter((apiName): apiName is string => typeof apiName === 'string' && apiName.length > 0)
    .map((apiName) => ({ type: 'SemanticModel', name: apiName }));
}

export type DataObjectType = 'Dlo' | 'Dmo' | 'Cio';
export type DataObjectRef = { type: DataObjectType; name: string };
const DATA_OBJECT_TYPES: readonly string[] = ['Dlo', 'Dmo', 'Cio'];

/**
 * The Data 360 tables a model reads (DLOs, DMOs, calculated insights), at any depth: logical views have
 * their own data objects. The model names them by developer name, and the save doesn't remap them.
 */
export function semanticModelDataObjects(definition: Json): DataObjectRef[] {
  const found = new Map<string, DataObjectRef>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
    } else if (isObject(value)) {
      const { dataObjectName: name, dataObjectType: type } = value;
      if (typeof name === 'string' && name && DATA_OBJECT_TYPES.includes(type)) {
        found.set(`${type}:${name}`, { type, name });
      }
      Object.values(value).forEach(walk);
    }
  };
  walk(definition);
  return [...found.values()];
}

function pick(shape: Shape, obj: Json): Json {
  const out: Json = {};
  for (const [key, rule] of Object.entries(shape)) {
    const value = obj[key];
    if (value === undefined || value === null) {
      continue;
    }
    if (rule === 'copy') {
      out[key] = decodeDeep(value);
    } else if (Array.isArray(rule)) {
      if (Array.isArray(value)) {
        out[key] = value.filter(isObject).map((item) => pick(rule[0], item));
      }
    } else if (isObject(value)) {
      const nested = pick(rule, value);
      if (Object.keys(nested).length > 0) {
        out[key] = nested;
      }
    }
  }
  return out;
}

function decodeDeep(value: unknown): unknown {
  if (typeof value === 'string') {
    return decodeHtmlEntities(value);
  }
  if (Array.isArray(value)) {
    return value.map(decodeDeep);
  }
  if (isObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, decodeDeep(v)]));
  }
  return value;
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
