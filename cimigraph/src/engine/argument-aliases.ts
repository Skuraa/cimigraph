export interface NumericArgumentAlias {
  canonical: string;
  aliases: readonly string[];
}

/**
 * Numeric aliases that the backend folds onto the advertised canonical key.
 * `depth` is the CLI flag name for `maxDepth` on impact and trace.
 */
export const TOOL_NUMERIC_ARGUMENT_ALIASES: Readonly<
  Record<string, readonly NumericArgumentAlias[]>
> = {
  impact: [{ canonical: 'maxDepth', aliases: ['depth'] }],
  trace: [{ canonical: 'maxDepth', aliases: ['depth'] }],
};

/**
 * Fold numeric aliases onto their canonical key (e.g. `depth` → `maxDepth`).
 * Conflicting values error; a single agreed value is written to the canonical
 * key and the alias keys are removed so every downstream reader sees one name.
 */
export function foldNumericToolArgumentAliases(
  toolName: string,
  params: Record<string, unknown>,
): { params: Record<string, unknown> } | { error: string } {
  const definitions = TOOL_NUMERIC_ARGUMENT_ALIASES[toolName];
  if (!definitions) return { params };

  const normalized = { ...params };
  for (const { canonical, aliases } of definitions) {
    const keys = [canonical, ...aliases];
    const supplied: Array<{ key: string; value: number }> = [];
    for (const key of keys) {
      if (!Object.prototype.hasOwnProperty.call(normalized, key)) continue;
      const value = normalized[key];
      if (value === undefined) continue;
      if (typeof value !== 'number') {
        return { error: `MCP parameter ${toolName}.${key} must be a number.` };
      }
      // #2279: some MCP adapters materialize an omitted optional number as 0,
      // and a coerced missing value arrives as NaN. Treat both sentinels as
      // absent so they cannot conflict with a real maxDepth or fold onto
      // `params.maxDepth || 3`. The handlers already map a non-positive or
      // non-integer maxDepth to their default; erroring here turned that
      // contract into an error payload instead.
      if (value === 0 || Number.isNaN(value)) continue;
      supplied.push({ key, value });
    }
    const distinctValues = new Set(supplied.map(({ value }) => value));
    if (distinctValues.size > 1) {
      return {
        error: `Conflicting MCP parameters for ${toolName}.${canonical}: ${supplied
          .map(({ key }) => key)
          .join(', ')} must agree.`,
      };
    }
    // Drop every source key, then write back the single agreed value (if any),
    // so a sentinel 0/NaN never survives on the canonical key.
    for (const key of keys) delete normalized[key];
    if (supplied.length > 0) normalized[canonical] = supplied[0].value;
  }
  return { params: normalized };
}
