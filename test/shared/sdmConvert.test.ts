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
import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import {
  semanticModelDataObjects,
  semanticModelDependencies,
  semanticModelToInput,
} from '../../src/shared/sdmConvert.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));

const READ_ONLY = [
  'id',
  'createdBy',
  'createdDate',
  'lastModifiedBy',
  'lastModifiedDate',
  'isQueryable',
  'overriddenProperties',
];

/** Every key at any depth, as dotted paths with list indexes dropped. */
function paths(value: any, prefix = ''): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => paths(item, prefix));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).flatMap(([k, v]) => [`${prefix}${k}`, ...paths(v, `${prefix}${k}.`)]);
  }
  return [];
}

describe('sdmConvert', () => {
  const output = fixture('sdm-output.json');
  const input = semanticModelToInput(output);

  it('keeps only input fields at the top level', () => {
    expect(Object.keys(input).sort()).to.deep.equal(
      [
        'agentEnabled',
        'apiName',
        'businessPreferences',
        'categories',
        'dataspace',
        'description',
        'dimensionHierarchies',
        'fieldsOverrides',
        'isAiDrafted',
        'isUpsertable',
        'label',
        'queryUnrelatedDataObjects',
        'semanticCalculatedDimensions',
        'semanticCalculatedMeasurements',
        'semanticDataObjects',
        'semanticGroupings',
        'semanticLogicalViews',
        'semanticMetrics',
        'semanticParameters',
        'semanticPredictionModels',
        'semanticRelationships',
        'sourceCreation',
        'workspaceId',
      ].sort()
    );
  });

  it('drops read-only, *Url and output-only fields at every depth', () => {
    const keys = paths(input).map((p) => p.split('.').pop()!);
    for (const key of [...READ_ONLY, 'level', 'isPrimaryKey', 'storageDataType', 'url']) {
      expect(keys, key).to.not.include(key);
    }
    expect(keys.filter((k) => k.endsWith('Url'))).to.deep.equal([]);
  });

  it('keeps the nested definitions', () => {
    expect(input.semanticDataObjects).to.have.length(output.semanticDataObjects.length);
    const orders = input.semanticDataObjects[0];
    expect(orders).to.include({
      apiName: 'Orders',
      dataObjectName: 'superstore_orders04223644975__dll',
      dataObjectType: 'Dlo',
    });
    expect(orders.semanticDimensions[0]).to.include({ apiName: 'Category', dataObjectFieldName: 'Category_o__c' });
    expect(orders.semanticMeasurements[0]).to.include({
      apiName: 'Discount',
      aggregationType: 'Average',
      isAggregatable: true,
    });
    expect(input.semanticRelationships[0].criteria[0]).to.deep.equal(output.semanticRelationships[0].criteria[0]);
  });

  it('html-decodes expressions', () => {
    const band = input.semanticCalculatedDimensions.find((d: any) => d.apiName === 'Order_Size_Band');
    expect(band.expression).to.equal(
      'IF [Orders].[Sales] >= 500 THEN "Large" ELSEIF [Orders].[Sales] >= 100 THEN "Medium" ELSE "Small" END'
    );
  });

  it('drops a currency without an id', () => {
    expect(input).to.not.have.property('currency');
    expect(semanticModelToInput({ ...output, currency: { id: 'USD', useOrgDefault: false } }).currency).to.deep.equal({
      id: 'USD',
    });
  });

  it('sends hierarchies and the model filter under their input names', () => {
    const converted = semanticModelToInput({
      ...output,
      semanticDimensionHierarchies: [
        {
          apiName: 'Geo',
          label: 'Geo',
          id: 'x',
          levels: [{ definitionApiName: 'Orders', definitionFieldName: 'Region', position: 0, id: 'y' }],
        },
      ],
      modelFilter: {
        apiName: 'F',
        filterLogic: '1',
        filters: [{ fieldName: 'Region', operator: 'Equals', values: ['West'] }],
      },
    });
    expect(converted).to.not.have.any.keys('semanticDimensionHierarchies', 'modelFilter');
    expect(converted.dimensionHierarchies).to.deep.equal([
      {
        apiName: 'Geo',
        label: 'Geo',
        levels: [{ definitionApiName: 'Orders', definitionFieldName: 'Region', position: 0 }],
      },
    ]);
    expect(converted.semanticModelFilter.filters[0]).to.deep.equal({
      fieldName: 'Region',
      operator: 'Equals',
      values: ['West'],
    });
  });

  it('refuses partial models', () => {
    expect(() => semanticModelToInput({ ...output, isPartialSdm: true })).to.throw(/partial model/);
  });

  it('keeps a non-default dataspace and the prefixed name', () => {
    const converted = semanticModelToInput({ ...output, apiName: 'nd1_Sales', dataspace: 'ndd1' });
    expect(converted).to.include({ apiName: 'nd1_Sales', dataspace: 'ndd1' });
  });

  it('depends on its base models', () => {
    expect(semanticModelDependencies(output)).to.deep.equal([]);
    expect(semanticModelDependencies({ baseModels: [{ apiName: 'Base_SDM', id: 'x' }, {}] })).to.deep.equal([
      { type: 'SemanticModel', name: 'Base_SDM' },
    ]);
    expect(semanticModelDependencies({ baseModels: { apiName: 'Not_A_List' } })).to.deep.equal([]);
    expect(semanticModelDependencies({ baseModels: ['Base_SDM', null] })).to.deep.equal([]);
  });

  it('lists the Data 360 tables it reads, including inside logical views, once each', () => {
    expect(
      semanticModelDataObjects({
        semanticDataObjects: [
          { apiName: 'A', dataObjectName: 'orders__dll', dataObjectType: 'Dlo' },
          { apiName: 'B', dataObjectName: 'orders__dll', dataObjectType: 'Dlo' },
          { apiName: 'C', dataObjectName: 'q', dataObjectType: 'CustomSql' },
        ],
        semanticLogicalViews: [{ semanticDataObjects: [{ dataObjectName: 'Acct__dlm', dataObjectType: 'Dmo' }] }],
        semanticCalculatedMeasurements: [{ dataObjectName: 'Score__cio', dataObjectType: 'Cio' }],
      })
    ).to.deep.equal([
      { type: 'Dlo', name: 'orders__dll' },
      { type: 'Dmo', name: 'Acct__dlm' },
      { type: 'Cio', name: 'Score__cio' },
    ]);
  });
});
