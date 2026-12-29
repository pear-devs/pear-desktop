import { deepmergeCustom } from 'deepmerge-ts';

/**
 * Deep merge used for config values (e.g. plugin defaults + stored config).
 *
 * Arrays are replaced instead of concatenated: with the default `deepmerge`,
 * a stored `[960, 580]` merged over a default `[10, 10]` became
 * `[10, 10, 960, 580]`, so code reading the first items got the default back.
 */
export const deepmerge = deepmergeCustom({
  mergeArrays: false,
});
