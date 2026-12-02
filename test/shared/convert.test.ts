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
import { decodeHtmlEntities, toInput } from '../../src/shared/convert.js';
import { findDependencies } from '../../src/shared/dependencies.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixture = (name: string): any =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8'));

describe('convert', () => {
  describe('visualization', () => {
    const output = fixture('viz-output.json');
    const input = toInput('Visualization', output);

    it('keeps only input fields', () => {
      expect(Object.keys(input).sort()).to.deep.equal(
        ['dataSource', 'fields', 'interactions', 'label', 'name', 'view', 'visualSpecification', 'workspace'].sort()
      );
    });

    it('strips read-only ids from fields and view', () => {
      for (const field of Object.values<unknown>(input.fields)) {
        expect(field).to.not.have.property('id');
      }
      expect(input.view).to.not.have.any.keys('id', 'isOriginal');
      expect(input.view.viewSpecification).to.deep.equal(output.view.viewSpecification);
    });

    it('reduces references to their input shape', () => {
      expect(input.workspace).to.deep.equal({ id: output.workspace.id, name: output.workspace.name });
      expect(input.dataSource).to.not.have.property('url');
    });

    it('html-decodes interaction descriptors', () => {
      const decoded = toInput('Visualization', {
        ...output,
        interactions: [{ parameters: { field: '{&quot;a&quot;:1}', destination: { target: '&lt;x&gt;' } } }],
      });
      expect(decoded.interactions[0].parameters).to.deep.equal({ field: '{"a":1}', destination: { target: '<x>' } });
    });

    it('depends on its semantic model', () => {
      expect(findDependencies('Visualization', output).dependencies).to.deep.equal([
        { type: 'SemanticModel', name: output.dataSource.name },
      ]);
    });
  });

  describe('dashboard', () => {
    const output = fixture('dashboard-output.json');
    const input = toInput('Dashboard', output);

    it('drops read-only top-level fields', () => {
      expect(input).to.not.have.any.keys(
        'id',
        'url',
        'createdBy',
        'createdDate',
        'lastModifiedBy',
        'lastModifiedDate',
        'permissions',
        'customViews',
        'workspaceIdOrApiName'
      );
    });

    it('strips layout, page and widget-position ids', () => {
      const layout = input.layouts[0];
      expect(layout).to.not.have.property('id');
      expect(layout.pages[0]).to.not.have.property('id');
      expect(layout.pages[0].widgets[0]).to.not.have.property('id');
    });

    it('reduces widget sources to {id, name}', () => {
      const widget = input.widgets.visualization_1;
      expect(widget).to.not.have.any.keys('id', 'status');
      expect(widget.source).to.deep.equal({
        id: output.widgets.visualization_1.source.id,
        name: 'Sales_By_Category',
      });
    });

    it('keeps dynamic tokens without their read-only parts', () => {
      const withTokens = toInput('Dashboard', {
        ...output,
        widgets: {
          p1: {
            type: 'parameter',
            name: 'p1',
            dynamicTokens: {
              token_0: { id: 'x', status: 'y', query: 'q', source: { id: 's', name: 'SDM', label: 'L' } },
            },
          },
        },
      });
      expect(withTokens.widgets.p1.dynamicTokens).to.deep.equal({
        token_0: { query: 'q', source: { id: 's', name: 'SDM' } },
      });
    });

    it('finds visualization and semantic model dependencies', () => {
      const { dependencies } = findDependencies('Dashboard', {
        widgets: {
          v: { type: 'visualization', name: 'v', source: { name: 'Viz_A', type: 'Visualization' } },
          f: { type: 'filter', name: 'f', source: { name: 'SDM_A' } },
          t: { type: 'text', name: 't', dynamicTokens: { token_0: { source: { name: 'SDM_A' } } } },
          x: { type: 'text', name: 'x' },
        },
      });
      expect(dependencies).to.deep.equal([
        { type: 'Visualization', name: 'Viz_A' },
        { type: 'SemanticModel', name: 'SDM_A' },
      ]);
    });
  });

  it('decodes in one pass, so &amp; never starts another entity', () => {
    expect(decodeHtmlEntities('&amp;lt;')).to.equal('&lt;');
    expect(decodeHtmlEntities('&#38;lt;')).to.equal('&lt;');
  });

  it('decodes numeric entities and leaves unknown ones', () => {
    expect(decodeHtmlEntities('&#39;a&#x27; &#X3C; &nbsp; &#99999999;')).to.equal("'a' < &nbsp; &#99999999;");
  });
});
