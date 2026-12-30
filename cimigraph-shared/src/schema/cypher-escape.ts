
export const escapeCypherString = (value: string): string =>
  value.replaceAll('\\', '\\\\').replaceAll("'", String.raw`\'`);
