import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, test } from 'vitest';
import { CsvFile } from '../src/csv.js';

const directories: string[] = [];

afterEach(() => {
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture(contents: string): string {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'codelijst-csv-'));
    directories.push(directory);
    const file = path.join(directory, 'input.csv');
    fs.writeFileSync(file, contents);
    return file;
}

test('removes only empty columns and preserves remaining CSV field formatting', () => {
    const file = fixture('id,referenceParent,label,referenceRelation,tail\n1,,"quoted, label",,end\n,,,,\n');
    const csv = new CsvFile(file);

    assert.deepEqual(csv.removeColumns(['referenceParent', 'referenceRelation']), ['referenceParent', 'referenceRelation']);
    assert.equal(csv.toString(), 'id,label,tail\n1,"quoted, label",end\n,,\n');
});

test('refuses to remove populated columns without changing the CSV', () => {
    const original = 'id,referenceParent,label\n1,parent,Label\n';
    const file = fixture(original);
    const csv = new CsvFile(file);

    assert.throws(() => csv.removeColumns(['referenceParent']), /cannot remove non-empty column/);
    assert.equal(csv.toString(), original);
});
