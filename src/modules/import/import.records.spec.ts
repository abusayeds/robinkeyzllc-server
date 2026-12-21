import {
  findRecordIssues,
  parsePreviousRecord,
  teamRecordsOf,
} from './import.rows';
import { readImportFile } from './import.csv';

describe('Previous Record column (Dynamic FA §17)', () => {
  it('reads W-L and W-L-T', () => {
    expect(parsePreviousRecord('45-37')).toEqual({
      wins: 45,
      losses: 37,
      ties: 0,
    });
    expect(parsePreviousRecord(' 512-410-68 ')).toEqual({
      wins: 512,
      losses: 410,
      ties: 68,
    });
    expect(parsePreviousRecord('')).toBeNull();
    expect(parsePreviousRecord(undefined)).toBeNull();
    expect(parsePreviousRecord('45/37')).toBe('invalid');
    expect(parsePreviousRecord('0-0')).toBe('invalid');
  });

  it('flags conflicting values for the same team, and bad formats', () => {
    const issues = findRecordIssues([
      {
        lineNumber: 2,
        previousRecord: '45-37',
        teamId: 1,
        isFreeAgent: false,
        team: 'A',
      },
      {
        lineNumber: 3,
        previousRecord: '45-37',
        teamId: 1,
        isFreeAgent: false,
        team: 'A',
      },
      {
        lineNumber: 4,
        previousRecord: '',
        teamId: 1,
        isFreeAgent: false,
        team: 'A',
      },
      {
        lineNumber: 5,
        previousRecord: '40-42',
        teamId: 2,
        isFreeAgent: false,
        team: 'B',
      },
      {
        lineNumber: 6,
        previousRecord: '41-41',
        teamId: 2,
        isFreeAgent: false,
        team: 'B',
      },
      {
        lineNumber: 7,
        previousRecord: 'abc',
        teamId: 3,
        isFreeAgent: false,
        team: 'C',
      },
      {
        lineNumber: 8,
        previousRecord: '10-5',
        teamId: null,
        isFreeAgent: true,
        team: 'FA',
      },
    ]);
    expect(issues.has(2)).toBe(false);
    expect(issues.has(3)).toBe(false);
    expect(issues.get(5)?.[0].message).toContain('different records');
    expect(issues.get(6)?.[0].message).toContain('different records');
    expect(issues.get(7)?.[0].field).toBe('previous_year');
    expect(issues.has(8)).toBe(true);
  });

  it('takes one record per team', () => {
    const map = teamRecordsOf(
      [
        { rawPreviousRecord: null, teamId: 1, rawTeam: 'A' },
        { rawPreviousRecord: '45-37', teamId: 1, rawTeam: 'A' },
        { rawPreviousRecord: '30-52-1', teamId: 2, rawTeam: 'B' },
      ],
      () => false,
    );
    expect(map.get(1)).toEqual({ wins: 45, losses: 37, ties: 0 });
    expect(map.get(2)).toEqual({ wins: 30, losses: 52, ties: 1 });
  });

  it('reads the previous_year column, and the old previous_record name', () => {
    for (const column of ['previous_year', 'Previous Record']) {
      const file = readImportFile(
        `team,player,bird_years,2026-27,${column}\nBOS,Jayson Tatum,5,30000000,120-85\n`,
      );
      expect(file.fileIssues).toEqual([]);
      expect(file.ignoredColumns).toEqual([]);
      expect(file.rows[0].previousRecord).toBe('120-85');
    }
  });
});
