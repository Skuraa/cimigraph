export type Selection =
  | { type: 'communities' }
  | { type: 'members' | 'callers' | 'callees'; id: string }
  | { type: 'search'; text: string };

export interface Item {
  id: string;
  name: string;
  path?: string;
  line?: number;
  kind?: string;
  size?: number;
}

const symbols = `RETURN DISTINCT n.id AS id, n.name AS name, n.filePath AS path,
  labels(n) AS kind, n.startLine AS line ORDER BY name, path, id`;

const queries = {
  communities: `MATCH (c:Community)
    RETURN c.id AS id, c.heuristicLabel AS name, c.symbolCount AS size ORDER BY size DESC, id`,
  members: `MATCH (n)-[:CodeRelation {type:'MEMBER_OF'}]->(c:Community) WHERE c.id=$id ${symbols}`,
  search: `MATCH (n) WHERE lower(n.name) CONTAINS lower($text)
    AND n.filePath IS NOT NULL AND NOT labels(n) IN ['File','Folder'] ${symbols}`,
  callers: `MATCH (n)-[:CodeRelation {type:'CALLS'}]->(f) WHERE f.id=$id ${symbols}`,
  callees: `MATCH (f)-[:CodeRelation {type:'CALLS'}]->(n) WHERE f.id=$id ${symbols}`,
};

// Read one extra record for pagination without counting or downloading all matches.
export function pageRequest(selection: Selection, page: number) {
  const size = selection.type === 'callers' || selection.type === 'callees' ? 5 : 12;
  const params: Record<string, string | number> = { skip: page * size, limit: size + 1 };
  if ('id' in selection) params.id = selection.id;
  if ('text' in selection) params.text = selection.text;
  return { cypher: queries[selection.type] + ' SKIP $skip LIMIT $limit', params, size };
}

export function toItem(row: Record<string, unknown>): Item {
  if (typeof row.id !== 'string' || !row.id) throw new Error('Missing graph ID');
  return {
    id: row.id,
    name: typeof row.name === 'string' && row.name ? row.name : row.id,
    path: typeof row.path === 'string' ? row.path : undefined,
    line: typeof row.line === 'number' ? row.line : undefined,
    kind: typeof row.kind === 'string' ? row.kind : undefined,
    size: typeof row.size === 'number' ? row.size : undefined,
  };
}
