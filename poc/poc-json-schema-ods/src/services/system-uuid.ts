import type { ReferenceRecord } from 'codelijst-rie-iepr-poc-json-schema';
import type { LookupChoice, RecordPlan, TabularColumn, TabularPlan, WorkbookMetadata } from '../models/tabular-plan.js';
import { businessLayout, inputColumns, parentKeyComponents } from './workbook-layout.js';
import { columnLetter } from './odf.js';

const implementedBy = 'http://www.w3.org/ns/ssn/implementedBy';

export function systemUuid(choice: LookupChoice, references: ReferenceRecord[]): string | undefined {
  const reference = references.find(item => item.id === choice.value);
  if (!reference) return undefined;
  if (reference.uuid) return reference.uuid;
  const targets = reference.relations?.[implementedBy];
  if (!targets) return undefined;
  if (targets.length !== 1) throw new Error(`System projection must have exactly one target: ${reference.id}.`);
  return references.find(item => item.id === targets[0])?.uuid;
}

export interface UuidColumn {
  id: string;
  inputId: string;
  column: TabularColumn;
  first: number;
  last: number;
}

export function uuidColumns(plan: TabularPlan, metadata: WorkbookMetadata, record: RecordPlan): UuidColumn[] {
  const ranges = new Map<string, { first: number; last: number }>();
  let row = 3;
  for (const owner of plan.records) for (const column of owner.columns) {
    if (businessLayout(plan) && !inputColumns(owner).includes(column)) continue;
    const choices = metadata.lookups[column.id];
    if (!choices?.length) continue;
    ranges.set(column.id, { first: row, last: row + choices.length - 1 });
    row += choices.length;
  }
  const fields = businessLayout(plan) ? inputColumns(record) : record.columns;
  const columns = [
    ...parentKeyComponents(plan, record).map(component => ({ inputId: component.id, column: component.column })),
    ...fields.map(column => ({ inputId: column.id, column })),
  ];
  return columns.flatMap(({ inputId, column }) => {
    if (column.schema['x-inline-array']) return [];
    const choices = metadata.lookups[column.id];
    const range = ranges.get(column.id);
    if (!choices?.length || !range) return [];
    const uuids = choices.map(choice => systemUuid(choice, metadata.references));
    if (!uuids.some(Boolean)) return [];
    if (uuids.some(uuid => !uuid)) throw new Error(`A system UUID is missing for ${record.title}: ${column.title}.`);
    return [{ id: `@system-uuid:${inputId}`, inputId, column, ...range }];
  });
}

export function uuidFormula(inputColumn: number, row: number, first: number, last: number): string {
  const cell = `[.${columnLetter(inputColumn)}${row}]`;
  const exact = `SUBSTITUTE(SUBSTITUTE(SUBSTITUTE(${cell};"~";"~~");"*";"~*");"?";"~?")`;
  return `of:=IF(${cell}="";"";IFERROR(VLOOKUP(${exact};[$'Keuzelijsten'.$C$${first}:.$F$${last}];4;0);""))`;
}
