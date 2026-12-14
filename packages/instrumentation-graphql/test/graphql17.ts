/*
 * Copyright The OpenTelemetry Authors
 * SPDX-License-Identifier: Apache-2.0
 */

import type * as graphql17Types from 'graphql17';

// `npm test` uses the `graphql17` alias next to the graphql 16 devDependency.
// test-all-versions installs the version under test as `graphql`, so use it then.
// Only `graphql/version` is read here: an early load of graphql 16 would stop
// the other test file from patching it. graphql 14.0.0 has no such module.
function installedGraphqlVersion(): string | undefined {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require('graphql/version').version;
  } catch {
    return undefined;
  }
}

const graphql17: typeof graphql17Types = installedGraphqlVersion()?.startsWith(
  '17.'
)
  ? // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('graphql')
  : // eslint-disable-next-line @typescript-eslint/no-require-imports
    require('graphql17');

export = graphql17;
