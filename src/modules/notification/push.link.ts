/** Adds `league=ID` to an in-app link; any other link is left alone. */
export function withLeague(link: string | null, leagueId: number | null) {
  if (!link || !leagueId || !link.startsWith('/')) return link;
  const [path, hash] = link.split('#');
  const joined = `${path}${path.includes('?') ? '&' : '?'}league=${leagueId}`;
  return hash === undefined ? joined : `${joined}#${hash}`;
}
