import { parseCsv } from '../../utils/csv';
import { buildImportReadme } from './import.readme';

describe('import README (V7 item 16)', () => {
  const seasons = ['2026-27', '2027-28', '2028-29'];
  const grid = parseCsv(buildImportReadme(seasons));
  const columnsTable = grid.slice(
    1,
    // parseCsv drops blank lines, so the tags table header ends it.
    grid.findIndex((row) => row[0] === 'Season tag'),
  );

  it('lists every column the template carries, in template order', () => {
    expect(columnsTable.map((row) => row[0])).toEqual([
      'team',
      'player',
      'bird_years',
      ...seasons,
      'contract_type',
      'signed_via',
      'signed_season',
      'previous_year',
    ]);
  });

  it('gives each column required or optional, a purpose, a format and an example', () => {
    for (const row of columnsTable) {
      expect(row).toHaveLength(5);
      expect(row[1]).toMatch(/^(Required|Optional)/);
      row.slice(2).forEach((value) => expect(value.length).toBeGreaterThan(0));
    }
    const required = columnsTable
      .filter((row) => row[1].startsWith('Required'))
      .map((row) => row[0]);
    expect(required).toEqual(['team', 'player', 'bird_years', '2026-27']);
  });
});
