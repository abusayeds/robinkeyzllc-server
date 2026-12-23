import { CONTRACT_TYPE_CHOICES, SIGNED_VIA_CHOICES } from './import.rows';

/**
 * V7 item 16: the README downloaded with the import template. One row per
 * column the template carries, saying whether it is required, what it is
 * for, its format and an example, then the tags a season cell can carry.
 *
 * A CSV, like the template, so it opens in the same spreadsheet program.
 */

type ReadmeRow = [
  column: string,
  required: string,
  purpose: string,
  format: string,
  example: string,
];

const cell = (value: string) =>
  /[",\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;

const line = (values: string[]) => values.map(cell).join(',');

export function buildImportReadme(seasons: string[]): string {
  const first = seasons[0] ?? '2026-27';

  const columns: ReadmeRow[] = [
    [
      'team',
      'Required',
      'The team the player is on.',
      'Team abbreviation or full name.',
      'BOS or Boston Celtics',
    ],
    [
      'player',
      'Required',
      "The player's name, matched to Avora's player list.",
      'Full name. Accents, "Jr." and periods are optional.',
      'Nikola Vucevic',
    ],
    [
      'bird_years',
      'Required',
      'Seasons in a row he has been on this team. Decides his Bird rights and cap hold.',
      'Whole number. 0 for a new signing.',
      '3',
    ],
    ...seasons.map(
      (season, i): ReadmeRow => [
        season,
        i === 0 ? 'Required (at least one season column)' : 'Optional',
        `His salary for ${season}.`,
        'Plain number, no $ or commas, plus a tag if needed (see the tags below). Blank if there is no salary that season.',
        i === 0 ? '35000000' : '39000000 PO',
      ],
    ),
    [
      'contract_type',
      'Optional',
      'The kind of contract. Blank means Standard. On a cap hold row, the contract he is coming off: Rookie Scale and Veteran Minimum change his cap hold, and a Two-Way player gets none.',
      `One of: ${CONTRACT_TYPE_CHOICES}.`,
      'Rookie Scale',
    ],
    [
      'signed_via',
      'Optional',
      'How the contract was signed. Blank means Cap Space. Bird rights come from bird_years automatically.',
      `One of: ${SIGNED_VIA_CHOICES}.`,
      'Non-Taxpayer MLE',
    ],
    [
      'signed_season',
      'Optional',
      "Only if the contract was signed this season. It uses up that team's exception, and hard-cap rules apply.",
      'Season label.',
      first,
    ],
    [
      'previous_year',
      'Optional',
      "The team's record last season. Fill it on at least one of the team's rows; every row that has it must show the same record. Free agency team strength uses it in the league's first Avora season.",
      'Wins-losses, or wins-losses-ties.',
      '120-85',
    ],
  ];

  const tags: [string, string, string][] = [
    ['PO', 'Player option', '35000000 PO'],
    ['TO', 'Team option', '4000000 TO'],
    [
      'CH',
      "Cap hold: you hold his rights but he isn't signed. Leave out the amount and Avora calculates it; type an amount to set it yourself.",
      'CH or 12000000 CH',
    ],
    ['DC', 'Dead cap from a waived or bought-out player', '3000000 DC'],
    ['DC S', 'Dead cap from a stretched contract', '1200000 DC S'],
    ['ETO', 'Early termination option', '30000000 ETO'],
    ['NG', 'Non-guaranteed', '2100000 NG'],
    [
      'PG',
      'Partially guaranteed. The second number is the guaranteed part.',
      '2100000 PG 500000',
    ],
    [
      'QO',
      'Qualifying offer. He becomes a restricted free agent, and his cap hold is the higher of the formula and this offer.',
      '6000000 QO',
    ],
  ];

  return (
    [
      line([
        'Column',
        'Required or optional',
        "What it's for",
        'Format',
        'Example',
      ]),
      ...columns.map((row) => line(row)),
      '',
      line(['Season tag', 'Meaning', 'Example']),
      ...tags.map((row) => line(row)),
      '',
      line(['Notes']),
      line(['Optional columns can be left blank.']),
      line([
        'A two-way player: put 0 in each season column and set contract_type to Two-Way.',
      ]),
      line(['Save the template as CSV (CSV UTF-8 in Excel) before uploading.']),
      line([
        'A waived player now on another team takes two rows: the dead cap on the team that waived him and his contract on his new team.',
      ]),
    ].join('\n') + '\n'
  );
}
