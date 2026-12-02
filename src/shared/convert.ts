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
import { TableauAssetType } from './bundle.js';

// The Connect payloads are large and version-dependent; only the parts we reshape are typed.
/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call */
type Json = Record<string, any>;

export function toInput(type: TableauAssetType, output: Json): Json {
  return type === 'Visualization' ? vizToInput(output) : dashboardToInput(output);
}

function vizToInput(output: Json): Json {
  return dropUndefined({
    name: output.name,
    label: output.label,
    description: output.description,
    workspace: { id: output.workspace?.id, name: output.workspace?.name },
    dataSource: {
      id: output.dataSource?.id,
      name: output.dataSource?.name,
      type: output.dataSource?.type,
      label: output.dataSource?.label,
    },
    fields: mapValues(output.fields ?? {}, (field: Json) => without(field, 'id')),
    visualSpecification: output.visualSpecification,
    // view.id and view.isOriginal are read-only
    view: output.view && {
      label: output.view.label,
      name: output.view.name,
      viewSpecification: output.view.viewSpecification,
    },
    interactions: decodeInteractions(output.interactions),
    parameters: output.parameters,
  });
}

function dashboardToInput(output: Json): Json {
  const widgets = mapValues(output.widgets ?? {}, (widget: Json) => {
    const source = widget.source?.id || widget.source?.name ? reference(widget.source) : undefined;
    return dropUndefined({
      type: widget.type,
      name: widget.name,
      source,
      parameters: widget.parameters,
      actions: widget.actions,
      // Parameter valueSource and text token inserts reference these by name, so they must be kept.
      dynamicTokens:
        widget.dynamicTokens &&
        mapValues(widget.dynamicTokens, (token: Json) => {
          const rest = without(token, 'id', 'status', 'source');
          return token.source ? { ...rest, source: reference(token.source) } : rest;
        }),
    });
  });

  const layouts = (output.layouts ?? []).map((layout: Json) => ({
    name: layout.name,
    columnCount: layout.columnCount,
    rowHeight: layout.rowHeight,
    maxWidth: layout.maxWidth,
    style: layout.style,
    pages: (layout.pages ?? []).map((page: Json) => ({
      name: page.name,
      label: page.label,
      widgets: (page.widgets ?? []).map((w: Json) => ({
        name: w.name,
        row: w.row,
        column: w.column,
        rowspan: w.rowspan,
        colspan: w.colspan,
      })),
    })),
  }));

  return dropUndefined({
    name: output.name,
    label: output.label,
    description: output.description,
    customConfig: output.customConfig,
    widgets,
    layouts,
    style: output.style,
  });
}

/** Asset references are {id, name} on input; the create rejects the output's extra label/type/url. */
function reference(ref: Json): Json {
  return { id: ref.id, name: ref.name };
}

/**
 * The GET returns interaction descriptors (parameters.field, parameters.destination.target) as
 * HTML-entity-encoded JSON, but the create parses them as plain JSON and fails with
 * INVALID_INTERACTION_FIELD_FORMAT.
 */
function decodeInteractions(interactions: unknown): unknown {
  if (!Array.isArray(interactions)) {
    return interactions;
  }
  return interactions.map((interaction: Json) => {
    const params = interaction?.parameters;
    if (!params) {
      return interaction;
    }
    const decoded: Json = { ...params };
    if (typeof params.field === 'string') {
      decoded.field = decodeHtmlEntities(params.field);
    }
    if (typeof params.destination?.target === 'string') {
      decoded.destination = { ...params.destination, target: decodeHtmlEntities(params.destination.target) };
    }
    return { ...interaction, parameters: decoded };
  });
}

const NAMED_ENTITIES: Record<string, string> = { quot: '"', apos: "'", lt: '<', gt: '>', amp: '&' };

/** One pass, so a decoded "&" never starts another entity ("&amp;lt;" → "&lt;"). */
export function decodeHtmlEntities(value: string): string {
  return value.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (entity: string, body: string) => {
    if (body.startsWith('#')) {
      const hex = body[1] === 'x' || body[1] === 'X';
      const code = hex ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? entity;
  });
}

function mapValues(obj: Json, fn: (value: any) => any): Json {
  return Object.fromEntries(Object.entries(obj).map(([k, v]) => [k, fn(v)]));
}

/** A copy of `obj` without `keys` (read-only fields the create body doesn't take). */
function without(obj: Json, ...keys: string[]): Json {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => !keys.includes(k)));
}

/** Absent optional fields are omitted rather than sent as null. */
function dropUndefined(obj: Json): Json {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined));
}
