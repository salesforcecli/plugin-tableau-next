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
import { Messages, SfError } from '@salesforce/core';

/**
 * Like `messages.createError`, but with the error name given rather than derived from the key. For a message
 * that is one variant of an error: `error.RecordIdNotApiName` is still an InvalidApiNameError, so scripts
 * matching on the name don't need to know every wording.
 */
export function createNamedError(
  messages: Messages<string>,
  key: string,
  name: string,
  tokens: Array<string | number> = [],
  cause?: Error,
  extraActions: string[] = []
): SfError {
  const actionsKey = `${key}.actions`;
  const actions = [...(messages.messages.has(actionsKey) ? messages.getMessages(actionsKey) : []), ...extraActions];
  return new SfError(messages.getMessage(key, tokens), name, actions.length > 0 ? actions : undefined, cause);
}
