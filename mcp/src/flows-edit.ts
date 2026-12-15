// Adding, editing and deleting operationele flows, steps and fields.
// See flows.ts for the meaning of the columns.

import fs from 'node:fs';
import path from 'node:path';
import { escapeCsvField, type CsvFile, type CsvInput, type CsvRecord } from './csv.js';
import { isOperationalFile, OPERATIONAL_DATATYPES, Repo, uiOrder, type Located } from './flows.js';
import { loadReportingEntries, reportingEntriesPath } from '../../scripts/reporting-entries.mjs';
import { describeReferences, findReferences, merge, newProblems, type Changes } from './references.js';
import {
    CONCEPT_BASE, contextTerms, declaredPrefixes, declarePrefix, isDeclaredPrefix, isUrl, openCsv, prefixOf, repoRoot, sourceCsvFiles, sourceDir, splitValues,
} from './repo.js';
import {
    checkReference, checkTexts, fail, NUMERIC_DATATYPES, ValidationError, writeResult, type LineChange, type Problems, type WriteResult,
} from './rules.js';

const FIELD_CODE = /^[a-z][a-z0-9_-]*$/;

/** Column order of a new operationeel_*.csv file. */
const OPERATIONAL_HEADER = [
    '_id', '_type', 'topConceptOf', 'inScheme', 'prefLabel', 'definition', 'note', 'broaderPartitive', 'relevantObservation', 'relevantClass',
    'relevantFeatureClass', 'relevantDataType', 'relation', 'relevantRiepr', 'conditionPath', 'conditionValue',
    'relevantCodeList', 'relevantUnit', 'kwantiteitsAspect', 'drager', 'soortWaartbepaling', 'variabele', 'minValue', 'maxValue',
    'isVerplicht', 'isMeervoudig', 'isMultiselect', 'isOnzichtbaar', '_table_workbook', '_table_sheet', '_table_key',
    'ultimateFeatureOfInterestSource', 'observedProperty', '_ui_after', '_ui_first', 'related',
];

export interface FieldProperties {
    prefLabel: string;
    definition?: string;
    note?: string;
    /** Composite field this is a part of (broaderPartitive). */
    parent?: string;
    datatype?: string;
    relation?: string;
    codeList?: string[];
    unit?: string[];
    relevantClass?: string;
    relevantFeatureClass?: string[];
    relevantObservation?: string[];
    /** Published measurement concept observed by this observation, not a selected variable. */
    observedProperty?: string;
    /** Feature-selector field used as the ultimate feature of interest of this Sampling. */
    ultimateFeatureOfInterestSource?: string;
    tableWorkbook?: string;
    tableSheet?: string;
    tableKey?: string[];
    relevantRiepr?: string[];
    conditionPath?: string;
    conditionValue?: string;
    related?: string[];
    kwantiteitsAspect?: string;
    drager?: string;
    soortWaartbepaling?: string;
    /** Field of the same step where the stof (CSOR variabele) of this value is selected. */
    variabele?: string;
    /** Lower bound of a numeric value; a number from the tools, kept as text in the CSV. */
    minValue?: string | number;
    /** Upper bound of a numeric value; a number from the tools, kept as text in the CSV. */
    maxValue?: string | number;
    isVerplicht?: boolean;
    isMeervoudig?: boolean;
    isMultiselect?: boolean;
    isOnzichtbaar?: boolean;
    /** Show after this sibling (_ui_after). */
    uiAfter?: string;
    /** Show first among its siblings (_ui_first). */
    uiFirst?: boolean;
}

const COLUMNS: Record<keyof FieldProperties, string> = {
    prefLabel: 'prefLabel',
    definition: 'definition',
    note: 'note',
    parent: 'broaderPartitive',
    datatype: 'relevantDataType',
    relation: 'relation',
    codeList: 'relevantCodeList',
    unit: 'relevantUnit',
    relevantClass: 'relevantClass',
    relevantFeatureClass: 'relevantFeatureClass',
    relevantObservation: 'relevantObservation',
    observedProperty: 'observedProperty',
    ultimateFeatureOfInterestSource: 'ultimateFeatureOfInterestSource',
    tableWorkbook: '_table_workbook',
    tableSheet: '_table_sheet',
    tableKey: '_table_key',
    relevantRiepr: 'relevantRiepr',
    conditionPath: 'conditionPath',
    conditionValue: 'conditionValue',
    related: 'related',
    kwantiteitsAspect: 'kwantiteitsAspect',
    drager: 'drager',
    soortWaartbepaling: 'soortWaartbepaling',
    variabele: 'variabele',
    minValue: 'minValue',
    maxValue: 'maxValue',
    isVerplicht: 'isVerplicht',
    isMeervoudig: 'isMeervoudig',
    isMultiselect: 'isMultiselect',
    isOnzichtbaar: 'isOnzichtbaar',
    uiAfter: '_ui_after',
    uiFirst: '_ui_first',
};

const LIST_FIELDS = new Set<keyof FieldProperties>(['codeList', 'unit', 'relevantFeatureClass', 'relevantObservation', 'relevantRiepr', 'related', 'tableKey']);
const FLAG_FIELDS = new Set<keyof FieldProperties>(['isVerplicht', 'isMeervoudig', 'isMultiselect', 'isOnzichtbaar', 'uiFirst']);

function fieldProperties(record: CsvRecord): FieldProperties {
    const properties: Record<string, unknown> = {};
    for (const [key, column] of Object.entries(COLUMNS) as Array<[keyof FieldProperties, string]>) {
        const value = record[column] ?? '';
        if (LIST_FIELDS.has(key)) properties[key] = splitValues(value);
        else if (FLAG_FIELDS.has(key)) properties[key] = value === 'true';
        else properties[key] = value || undefined;
    }
    return properties as unknown as FieldProperties;
}

/** CSV cells for the given properties ('' clears a cell). */
function cells(properties: Partial<FieldProperties>): CsvInput {
    const result: CsvInput = {};
    for (const [key, value] of Object.entries(properties) as Array<[keyof FieldProperties, unknown]>) {
        const column = COLUMNS[key];
        if (!column) continue;
        if (Array.isArray(value)) result[column] = value.join('|');
        else if (typeof value === 'boolean') result[column] = value ? 'true' : '';
        else if (typeof value === 'number') result[column] = String(value);
        else result[column] = (value as string | undefined)?.trim() ?? '';
    }
    return result;
}

/** Opens CSV files lazily and saves the touched ones together. */
class Files {
    private readonly open = new Map<string, CsvFile>();

    get(file: string): CsvFile {
        let csv = this.open.get(file);
        if (!csv) {
            csv = openCsv(file);
            this.open.set(file, csv);
        }
        return csv;
    }

    /** Adds the columns `record` needs; only columns that are context.json terms are allowed. */
    ensureColumns(file: string, record: CsvInput, changes: LineChange[]): void {
        const csv = this.get(file);
        const terms = contextTerms();
        for (const [column, value] of Object.entries(record)) {
            if (!value || csv.hasColumn(column)) continue;
            if (!terms.has(column) && !['_table_workbook', '_table_sheet', '_table_key'].includes(column)) throw new ValidationError(`Column '${column}' is not a term in src/source/context.json.`);
            // Keep the column order of OPERATIONAL_HEADER: after the nearest preceding column the file has.
            const known = OPERATIONAL_HEADER.indexOf(column);
            const after = known > 0 ? OPERATIONAL_HEADER.slice(0, known).reverse().find(c => csv.hasColumn(c)) : undefined;
            csv.addColumn(column, after);
            changes.push({ file: `src/source/${file}`, note: `added column ${column}` });
        }
    }

    ensureHeader(file: string, columns: string[], changes: LineChange[]): void {
        const csv = this.get(file);
        const terms = contextTerms();
        for (const column of columns) {
            if (csv.hasColumn(column)) continue;
            if (!terms.has(column) && !['_table_workbook', '_table_sheet', '_table_key'].includes(column)) throw new ValidationError(`Column '${column}' is not a term in src/source/context.json.`);
            const known = OPERATIONAL_HEADER.indexOf(column);
            const after = known > 0 ? OPERATIONAL_HEADER.slice(0, known).reverse().find(c => csv.hasColumn(c)) : undefined;
            csv.addColumn(column, after);
            changes.push({ file: `src/source/${file}`, note: `added column ${column}` });
        }
    }

    row(file: string, id: string) {
        return this.get(file).rows.find(r => !r.blank && r.record._id === id && r.record._type);
    }

    saveAll(dryRun: boolean): void {
        if (!dryRun) this.open.forEach(csv => csv.save());
    }
}

function located(repo: Repo, id: string, what: string): Located {
    const found = repo.byId.get(id);
    if (!found || !isOperationalFile(found.file)) throw new ValidationError(`${id} is not ${what} in operationeel_*.csv.`);
    return found;
}

function resolveStep(repo: Repo, step: string): Located {
    const candidates = step.includes(':') ? [step] : [`conceptscheme:${step}`, `conceptscheme:operationeel_${step}`];
    for (const id of candidates) {
        const found = repo.byId.get(id);
        if (found?.record._type === 'skos:ConceptScheme' && isOperationalFile(found.file)) return found;
    }
    throw new ValidationError(`'${step}' is not a step (concept scheme) in an operationeel_*.csv file.`);
}

function siblingsOf(repo: Repo, scheme: string, parent: string | undefined, exclude?: string): CsvRecord[] {
    return repo.conceptsOf(scheme).map(c => c.record).filter(r => (r.broaderPartitive || undefined) === parent && r._id !== exclude);
}

function sosaClass(value: string | undefined, name: string): boolean {
    return [ `sosa:${name}`, `sosa-2023:${name}`, `http://www.w3.org/ns/sosa/${name}` ].includes(value ?? '');
}

/** Checks the properties of a field in `scheme`; `id` is the field's own id. */
function checkField(repo: Repo, scheme: string, id: string, p: FieldProperties): Problems {
    const errors: string[] = [];
    const warnings: string[] = [];
    checkTexts({ prefLabel: p.prefLabel, definition: p.definition }, errors, warnings);
    const inStep = new Set(repo.conceptsOf(scheme).map(c => c.record._id));
    const codeList = p.codeList ?? [];
    const unit = p.unit ?? [];

    if (p.parent) {
        if (p.parent === id) errors.push('A field cannot be a part of itself.');
        else if (!inStep.has(p.parent)) errors.push(`parent ${p.parent} is not a field of ${scheme}.`);
        else {
            // No cycles through broaderPartitive.
            let current: string | undefined = p.parent;
            const seen = new Set<string>();
            while (current && !seen.has(current)) {
                if (current === id) {
                    errors.push(`parent ${p.parent} would make ${id} a part of itself.`);
                    break;
                }
                seen.add(current);
                current = repo.byId.get(current)?.record.broaderPartitive || undefined;
            }
            const parent = repo.byId.get(p.parent)!.record;
            if (parent.relevantDataType || parent.relevantCodeList) warnings.push(`parent ${p.parent} has its own datatype or code list; it becomes a composite with a value of its own.`);
        }
    }
    if (p.datatype && !(OPERATIONAL_DATATYPES as readonly string[]).includes(p.datatype)) {
        errors.push(`datatype '${p.datatype}' is not supported; use one of ${OPERATIONAL_DATATYPES.join(', ')}.`);
    }
    if (p.datatype && codeList.length) errors.push('Give either datatype or codeList, not both.');
    if (unit.length && !NUMERIC_DATATYPES.includes(p.datatype ?? '')) errors.push(`unit only applies to numeric datatypes (${NUMERIC_DATATYPES.join(', ')}).`);
    for (const [key, value] of [['minValue', p.minValue], ['maxValue', p.maxValue]] as const) {
        if (value === undefined || value === '') continue;
        if (!Number.isFinite(Number(value))) errors.push(`${key} '${value}' is not a number.`);
        else if (!NUMERIC_DATATYPES.includes(p.datatype ?? '')) errors.push(`${key} only applies to numeric datatypes (${NUMERIC_DATATYPES.join(', ')}).`);
    }
    if (Number.isFinite(Number(p.minValue)) && Number.isFinite(Number(p.maxValue)) && Number(p.minValue) > Number(p.maxValue)) {
        errors.push(`minValue (${p.minValue}) is greater than maxValue (${p.maxValue}).`);
    }
    if (p.isMultiselect && !codeList.length && !(p.relevantRiepr ?? []).length) errors.push('isMultiselect only applies to a selection (codeList or relevantRiepr).');

    for (const list of codeList) {
        if (/TODO/i.test(list)) warnings.push(`codeList ${list} is a placeholder.`);
        else if (repo.byId.has(list)) {
            if (!repo.isList(list)) errors.push(`codeList ${list} is not a concept scheme or collection.`);
        } else {
            checkReference(list, 'codeList', errors);
            if (['conceptscheme', 'collectie'].includes(prefixOf(list) ?? '')) errors.push(`codeList ${list} does not exist in this repo.`);
        }
    }
    for (const value of unit) {
        if (/TODO/i.test(value)) warnings.push(`unit ${value} is a placeholder.`);
        else if (!repo.byId.has(value)) checkReference(value, 'unit', errors);
    }
    for (const value of p.relevantRiepr ?? []) {
        if (isUrl(value) || prefixOf(value) === 'riepr') continue;
        if (!repo.byId.has(value)) errors.push(`relevantRiepr ${value} does not exist (use a type, a type scheme, an eigenschap or riepr:<Klasse>).`);
    }
    for (const [field, value] of [['relation', p.relation], ['relevantClass', p.relevantClass], ['kwantiteitsAspect', p.kwantiteitsAspect], ['drager', p.drager], ['soortWaartbepaling', p.soortWaartbepaling]] as const) {
        if (value) checkReference(value, field, errors);
    }
    for (const value of p.relevantFeatureClass ?? []) checkReference(value, 'relevantFeatureClass', errors);
    for (const target of p.relevantObservation ?? []) {
        const type = target === id ? p.relevantClass : repo.byId.get(target)?.record.relevantClass;
        if (target !== id && !inStep.has(target)) errors.push(`relevantObservation ${target} is not a field of ${scheme}.`);
        else if (!['riepr:Observatie', 'riepr:ObservatieVerzameling', 'sosa:Observation', 'sosa:ObservationCollection'].includes(type ?? '')) {
            errors.push(`relevantObservation ${target} is not an observation or observation collection.`);
        }
    }
    if (p.observedProperty) {
        const target = repo.byId.get(p.observedProperty)?.record;
        if (!['riepr:Observatie', 'sosa:Observation', 'sosa-2023:Observation', 'http://www.w3.org/ns/sosa/Observation'].includes(p.relevantClass ?? '')) {
            errors.push('observedProperty only applies to an Observation field.');
        } else if (!inStep.has(p.observedProperty) || target?.relevantCodeList || target?.relevantRiepr || !target?.relevantDataType) {
            errors.push('observedProperty must identify a measurement field of the same step, not a variable selector.');
        }
    }
    if (p.ultimateFeatureOfInterestSource) {
        const source = repo.byId.get(p.ultimateFeatureOfInterestSource)?.record;
        if (p.ultimateFeatureOfInterestSource === id || !inStep.has(p.ultimateFeatureOfInterestSource)) {
            errors.push(`ultimateFeatureOfInterestSource ${p.ultimateFeatureOfInterestSource} is not another field of ${scheme}.`);
        } else if (!sosaClass(p.relevantClass, 'Sampling')) {
            errors.push('ultimateFeatureOfInterestSource only applies to a sosa:Sampling field.');
        } else if (!sosaClass(source?.relevantClass, 'FeatureOfInterest') || !source?.relevantFeatureClass?.trim()) {
            errors.push(`ultimateFeatureOfInterestSource ${p.ultimateFeatureOfInterestSource} must select a feature of interest.`);
        }
    }
    if (Boolean(p.tableWorkbook) !== Boolean(p.tableSheet)) errors.push('tableWorkbook and tableSheet go together.');
    if (p.tableWorkbook && !/^[^/\\]+\.ods$/.test(p.tableWorkbook)) errors.push('tableWorkbook must be an .ods filename without a directory.');
    if (p.tableSheet && (p.tableSheet.length > 31 || /[\[\]:*?/\\]/.test(p.tableSheet))) errors.push('tableSheet must be a worksheet name of at most 31 characters without []:*?/\\.');
    if (new Set(p.tableKey).size !== (p.tableKey?.length ?? 0)) errors.push('tableKey cannot contain duplicate fields.');
    for (const key of p.tableKey ?? []) {
        if (key === id || !inStep.has(key)) errors.push(`tableKey ${key} must identify a child field of the same step.`);
        else {
            let current = repo.byId.get(key)?.record;
            if (current?.relevantUnit ||
                repo.rows.some(row => row.record.broaderPartitive === key) ||
                !(current?.relevantDataType || current?.relevantRiepr || current?.relevantCodeList)) {
                errors.push(`tableKey ${key} must be a scalar field or selection.`);
            }
            const seen = new Set<string>();
            while (current?.broaderPartitive && current.broaderPartitive !== id && !seen.has(current._id)) {
                seen.add(current._id);
                current = repo.byId.get(current.broaderPartitive)?.record;
                if (current?.isMeervoudig === 'true') errors.push(`tableKey ${key} crosses an independent repeated record.`);
            }
            if (current?.broaderPartitive !== id) errors.push(`tableKey ${key} is not owned by ${id}.`);
        }
    }
    if (p.variabele) {
        const selector = repo.byId.get(p.variabele)?.record;
        if (p.variabele === id) errors.push('variabele cannot point to the field itself.');
        else if (!inStep.has(p.variabele)) errors.push(`variabele ${p.variabele} is not a field of ${scheme}.`);
        else if (!selector?.relevantCodeList) errors.push(`variabele ${p.variabele} has no relevantCodeList, so no stof is selected there.`);
        else if (selector.broaderPartitive !== (p.parent ?? '')) warnings.push(`variabele ${p.variabele} is not a part of the same group as this field.`);
    }

    if (Boolean(p.conditionPath) !== Boolean(p.conditionValue)) errors.push('conditionPath and conditionValue go together.');
    if (p.conditionPath) {
        if (p.conditionPath === id) errors.push('A field cannot depend on itself.');
        else if (!inStep.has(p.conditionPath)) errors.push(`conditionPath ${p.conditionPath} is not a field of ${scheme}.`);
        else {
            const trigger = repo.byId.get(p.conditionPath)!.record;
            const options = splitValues(trigger.relevantCodeList).flatMap(list => repo.listMembers(list).map(m => m.id));
            if (options.length && !options.includes(p.conditionValue ?? '')) {
                errors.push(`conditionValue ${p.conditionValue} is not an option of ${p.conditionPath} (${options.join(', ')}).`);
            }
            if (trigger.relevantDataType === 'xsd:boolean' && !['true', 'false'].includes(p.conditionValue ?? '')) {
                errors.push(`conditionValue of the checkbox ${p.conditionPath} must be true or false.`);
            }
        }
    }
    for (const other of p.related ?? []) {
        if (other === id) errors.push('A field cannot be related to itself.');
        else if (!inStep.has(other)) errors.push(`related ${other} is not a field of ${scheme}.`);
    }

    if (p.uiFirst && p.uiAfter) errors.push('Give either uiFirst or uiAfter, not both.');
    if (p.uiAfter) {
        const siblings = siblingsOf(repo, scheme, p.parent, id).map(s => s._id);
        if (!siblings.includes(p.uiAfter)) errors.push(`uiAfter ${p.uiAfter} is not a sibling of this field (same step and parent): ${siblings.join(', ') || 'none'}.`);
        let current: string | undefined = p.uiAfter;
        const seen = new Set<string>();
        while (current && !seen.has(current)) {
            if (current === id) {
                errors.push(`uiAfter ${p.uiAfter} creates an ordering cycle.`);
                break;
            }
            seen.add(current);
            current = repo.byId.get(current)?.record._ui_after || undefined;
        }
    }
    if (p.uiFirst) {
        const other = siblingsOf(repo, scheme, p.parent, id).find(s => s._ui_first === 'true');
        if (other) warnings.push(`${other._id} is also marked first; consider reorder_fields.`);
    }
    return { errors, warnings };
}

/** Keeps `related` symmetric: every variant lists all the others. */
function syncRelated(files: Files, repo: Repo, id: string, before: string[], after: string[], changes: LineChange[]): void {
    for (const other of new Set([...before, ...after])) {
        const at = repo.byId.get(other);
        if (!at) continue;
        const row = files.row(at.file, other);
        if (!row) continue;
        const current = splitValues(row.record.related);
        const next = after.includes(other)
            ? [...new Set([...current, id])]
            : current.filter(v => v !== id);
        if (next.join('|') === current.join('|')) continue;
        const csv = files.get(at.file);
        const oldLine = csv.lines[row.index];
        files.ensureColumns(at.file, { related: next.join('|') }, changes);
        const newLine = csv.replaceLine(row.index, { ...row.record, related: next.join('|') });
        changes.push({ file: `src/source/${at.file}`, line: row.index + 1, before: oldLine, after: newLine, note: 'related kept symmetric' });
    }
}

/** Prefix of the field ids in a step: the one its fields (or the fields in its file) use. */
function stepPrefix(repo: Repo, step: Located, prefix?: string): string {
    if (prefix) {
        if (!isDeclaredPrefix(prefix)) throw new ValidationError(`prefix '${prefix}:' is not declared in config.yml.`);
        return prefix;
    }
    const inStep = repo.conceptsOf(step.record._id).map(c => prefixOf(c.record._id));
    const inFile = repo.rows.filter(r => r.file === step.file && r.record._type === 'skos:Concept').map(r => prefixOf(r.record._id));
    // A new flow file has no fields yet: use the prefix declared for operationeel-<flow>/.
    const flow = /^operationeel_(.+)\.csv$/.exec(step.file)?.[1].replace(/_/g, '-');
    const declared = Object.entries(declaredPrefixes()).find(([, uri]) => uri === `${CONCEPT_BASE}operationeel-${flow}/`)?.[0];
    const found = [...inStep, ...inFile].find(Boolean) ?? declared;
    if (!found) throw new ValidationError(`Cannot derive the id prefix for ${step.record._id}; pass prefix.`);
    return found;
}

// ---------------------------------------------------------------------------
// Fields
// ---------------------------------------------------------------------------

export function addField(params: FieldProperties & { step: string; code: string; prefix?: string; dryRun?: boolean }): WriteResult {
    const { step, code, prefix, dryRun = true, ...properties } = params;
    const repo = new Repo();
    const scheme = resolveStep(repo, step);
    const schemeId = scheme.record._id;
    if (!FIELD_CODE.test(code)) throw new ValidationError(`code '${code}' must be lowercase (a-z, 0-9, _ or -), e.g. 'brandstof_naam'.`);
    const id = `${stepPrefix(repo, scheme, prefix)}:${code}`;
    if (repo.byId.has(id)) throw new ValidationError(`${id} already exists.`);

    // Follow the ordering style of the siblings: when they are ordered, append after the last one.
    const fields: FieldProperties = { ...properties };
    const siblings = siblingsOf(repo, schemeId, fields.parent);
    if (!fields.uiFirst && !fields.uiAfter && siblings.some(s => s._ui_first === 'true' || s._ui_after)) {
        const ordered = uiOrder(siblings).filter(s => !s.conditionPath);
        fields.uiAfter = ordered.at(-1)?._id;
    } else if (!fields.uiFirst && !fields.uiAfter && siblings.length === 0) {
        fields.uiFirst = true;
    }
    const { errors, warnings } = checkField(repo, schemeId, id, fields);
    fail(errors);

    const files = new Files();
    const changes: LineChange[] = [];
    const record: CsvInput = {
        _id: id,
        _type: 'skos:Concept',
        topConceptOf: fields.parent ? '' : schemeId,
        inScheme: schemeId,
        ...cells(fields),
    };
    files.ensureColumns(scheme.file, record, changes);
    const csv = files.get(scheme.file);

    // Below the parent and its parts, or at the end of the step.
    let after = csv.rows.find(r => r.record._id === schemeId)?.index ?? 0;
    const subtree = new Set([fields.parent ?? schemeId]);
    for (const row of csv.rows.filter(r => !r.blank)) {
        const r = row.record;
        if (fields.parent ? (subtree.has(r._id) || subtree.has(r.broaderPartitive)) : r.inScheme === schemeId) {
            if (fields.parent) subtree.add(r._id);
            after = row.index;
        }
    }
    const lines = csv.insertAfter(after, [record]);
    syncRelated(files, repo, id, [], fields.related ?? [], changes);
    files.saveAll(dryRun);
    return writeResult({ action: `add field ${id} to ${schemeId}`, file: `src/source/${scheme.file}`, insertedLines: lines, changes, warnings, dryRun });
}

export type FieldChanges = Changes<FieldProperties>;

export function updateFlowItem({ id, set, dryRun = true }: { id: string; set: FieldChanges; dryRun?: boolean }): WriteResult {
    if ('code' in set || '_id' in set) throw new ValidationError('The id is a published URI and cannot be changed; add a new item and delete this one instead.');
    const unknown = Object.keys(set).filter(key => !Object.hasOwn(COLUMNS, key));
    if (unknown.length) throw new ValidationError(`Unknown field properties: ${unknown.join(', ')}.`);
    const repo = new Repo();
    const at = located(repo, id, 'a step or field');
    const files = new Files();
    const changes: LineChange[] = [];
    const csv = files.get(at.file);
    const row = files.row(at.file, id)!;
    const r = row.record;
    let warnings: string[] = [];
    let newCells: CsvInput;

    if (r._type === 'skos:ConceptScheme') {
        const allowed = ['prefLabel', 'definition'];
        const unknown = Object.keys(set).filter(k => !allowed.includes(k));
        if (unknown.length) throw new ValidationError(`For ${id} only ${allowed.join(', ')} can be changed (not ${unknown.join(', ')}).`);
        const errors: string[] = [];
        const before: Problems = { errors: [], warnings: [] };
        checkTexts({ prefLabel: r.prefLabel, definition: r.definition || undefined }, before.errors, before.warnings);
        const merged = { prefLabel: set.prefLabel ?? r.prefLabel, definition: set.definition === null ? undefined : (set.definition ?? (r.definition || undefined)) };
        const after: Problems = { errors, warnings: [] };
        checkTexts(merged, after.errors, after.warnings);
        const problems = newProblems(before, after);
        fail(problems.errors);
        warnings = problems.warnings;
        newCells = {};
        if (set.prefLabel !== undefined) newCells.prefLabel = set.prefLabel?.trim() ?? '';
        if (set.definition !== undefined) newCells.definition = set.definition?.trim() ?? '';
    } else {
        const current = fieldProperties(r);
        const target = merge(current, set as Changes<FieldProperties>);
        const before = checkField(repo, r.inScheme, id, current);
        const after = checkField(repo, r.inScheme, id, target);
        const problems = newProblems(before, after);
        fail(problems.errors);
        warnings = problems.warnings;
        const changed = Object.fromEntries(Object.keys(set).filter(k => k in COLUMNS).map(k => [k, target[k as keyof FieldProperties]]));
        newCells = cells(changed as Partial<FieldProperties>);
        if ('parent' in set) newCells.topConceptOf = target.parent ? '' : r.inScheme;
        if ('uiFirst' in set && target.uiFirst) newCells._ui_after = '';
        if ('uiAfter' in set && target.uiAfter) newCells._ui_first = '';
        if ('related' in set) syncRelated(files, repo, id, current.related ?? [], target.related ?? [], changes);
    }

    files.ensureColumns(at.file, newCells, changes);
    const oldLine = csv.lines[row.index];
    const newLine = csv.replaceLine(row.index, { ...row.record, ...newCells });
    if (newLine === oldLine && changes.length === 0) throw new ValidationError(`Nothing changes for ${id}.`);
    changes.unshift({ file: `src/source/${at.file}`, line: row.index + 1, before: oldLine, after: newLine });
    files.saveAll(dryRun);
    return writeResult({ action: `update ${id}`, changes, warnings, dryRun });
}

/** Move a complete ownership subtree without deleting or renaming published concepts. */
export function moveField({ field, step, parent, dryRun = true }: {
    field: string; step: string; parent?: string; dryRun?: boolean;
}): WriteResult {
    const repo = new Repo();
    const source = located(repo, field, 'an operational field');
    if (source.record._type !== 'skos:Concept') {
        throw new ValidationError(`${field} is not an operational field.`);
    }
    const destination = resolveStep(repo, step);
    if (source.file !== destination.file) {
        throw new ValidationError('move_field currently supports steps in the same operational CSV only.');
    }
    if (source.record.inScheme === destination.record._id && (source.record.broaderPartitive || undefined) === parent) {
        throw new ValidationError('The field is already in this step and parent.');
    }
    const subtree = new Set([field]);
    let changed = true;
    while (changed) {
        changed = false;
        for (const at of repo.rows) {
            if (at.record._type === 'skos:Concept' && subtree.has(at.record.broaderPartitive) && !subtree.has(at.record._id)) {
                if (at.file !== source.file || at.record.inScheme !== source.record.inScheme) {
                    throw new ValidationError(`Part ${at.record._id} is outside the source step; repair its ownership before moving.`);
                }
                subtree.add(at.record._id);
                changed = true;
            }
        }
    }
    if (parent && (subtree.has(parent) || !repo.conceptsOf(destination.record._id).some(at => at.record._id === parent))) {
        throw new ValidationError('The destination parent must be an existing field of the target step outside the moved subtree.');
    }
    const repeatedScope = (id: string | undefined): string[] => {
        const scope: string[] = [];
        const seen = new Set<string>();
        while (id && !seen.has(id)) {
            seen.add(id);
            const record = repo.byId.get(id)?.record;
            if (record?.isMeervoudig === 'true') scope.unshift(id);
            id = record?.broaderPartitive;
        }
        return scope;
    };
    const problemsFor = (record: CsvRecord): Problems => {
        const problems = checkField(repo, record.inScheme, record._id, fieldProperties(record));
        const ownScope = repeatedScope(record.broaderPartitive);
        for (const column of ['conditionPath', 'variabele', 'relevantObservation']) {
            for (const target of splitValues(record[column])) {
                const other = repo.byId.get(target)?.record;
                if (!other) continue;
                const targetScope = repeatedScope(column === 'relevantObservation' ? target : other.broaderPartitive);
                if (targetScope.some((id, index) => ownScope[index] !== id)) {
                    problems.errors.push(`${column} ${target} crosses independent repeated records.`);
                }
            }
        }
        return problems;
    };
    const affected = repo.rows.filter(at => at.file === source.file && at.record._type === 'skos:Concept');
    const before = new Map(affected.map(at => [at.record._id,
        problemsFor(at.record)]));
    const updates = new Map<string, CsvInput>();
    for (const at of affected.filter(at => !subtree.has(at.record._id) && at.record._ui_after === field)) {
        updates.set(at.record._id, source.record._ui_first === 'true'
            ? { _ui_first: 'true', _ui_after: '' } : { _ui_after: source.record._ui_after });
    }
    const siblings = uiOrder(siblingsOf(repo, destination.record._id, parent).filter(row => !subtree.has(row._id)));
    for (const id of subtree) {
        updates.set(id, { inScheme: destination.record._id,
            topConceptOf: id === field && !parent ? destination.record._id : '' });
    }
    updates.set(field, { ...updates.get(field), broaderPartitive: parent ?? '',
        _ui_first: siblings.length ? '' : 'true', _ui_after: siblings.at(-1)?._id ?? '' });
    for (const [id, update] of updates) Object.assign(repo.byId.get(id)!.record, update);
    const errors: string[] = [];
    const warnings: string[] = [];
    for (const at of affected) {
        const problems = newProblems(before.get(at.record._id)!,
            problemsFor(at.record));
        errors.push(...problems.errors.map(error => `${at.record._id}: ${error}`));
        if (subtree.has(at.record._id)) warnings.push(...problems.warnings.map(warning => `${at.record._id}: ${warning}`));
    }
    for (const scheme of new Set(affected.map(at => at.record.inScheme))) {
        const groups = new Map<string, CsvRecord[]>();
        for (const { record } of repo.conceptsOf(scheme)) {
            groups.set(record.broaderPartitive, [...(groups.get(record.broaderPartitive) ?? []), record]);
        }
        for (const group of groups.values()) uiOrder(group);
    }
    fail(errors);
    const files = new Files();
    const csv = files.get(source.file);
    const changes: LineChange[] = [];
    for (const [id, update] of updates) {
        const row = files.row(source.file, id)!;
        const before = csv.lines[row.index];
        const after = csv.replaceLine(row.index, { ...row.record, ...update });
        if (before !== after) changes.push({ file: `src/source/${source.file}`, line: row.index + 1, before, after });
    }
    files.saveAll(dryRun);
    return writeResult({ action: `move ${field} with ${subtree.size - 1} part(s) to ${destination.record._id}`,
        changes, warnings, dryRun });
}

/** Repoints _ui_after of the siblings that follow a removed field, so the order stays intact. */
function closeOrderingGap(files: Files, file: string, removed: CsvRecord, removedIds: Set<string>, changes: LineChange[]): void {
    const csv = files.get(file);
    for (const row of csv.rows.filter(r => !r.blank && r.record._ui_after === removed._id && !removedIds.has(r.record._id))) {
        const update = removed._ui_first === 'true' ? { _ui_first: 'true', _ui_after: '' } : { _ui_after: removed._ui_after };
        const before = csv.lines[row.index];
        const after = csv.replaceLine(row.index, { ...row.record, ...update });
        changes.push({ file: `src/source/${file}`, line: row.index + 1, before, after, note: 'ordering kept intact' });
    }
}

export function deleteField({ field, dryRun = true }: { field: string; dryRun?: boolean }): WriteResult {
    const repo = new Repo();
    const at = located(repo, field, 'a field');
    if (at.record._type !== 'skos:Concept') throw new ValidationError(`${field} is not a field; use delete_step or update_flow_item for steps.`);

    // The field with all its (nested) parts.
    const ids = new Set([field]);
    let grew = true;
    while (grew) {
        grew = false;
        for (const c of repo.conceptsOf(at.record.inScheme)) {
            if (ids.has(c.record.broaderPartitive) && !ids.has(c.record._id)) {
                ids.add(c.record._id);
                grew = true;
            }
        }
    }
    const references = findReferences([...ids], {
        ignore: ({ row, column }) => ids.has(row.record._id) || column === '_ui_after' || column === 'related',
    });
    fail(references.length ? [`${field} is still used; change these rows first:\n${describeReferences(references)}`] : []);

    const files = new Files();
    const changes: LineChange[] = [];
    syncRelated(files, repo, field, splitValues(at.record.related), [], changes);
    closeOrderingGap(files, at.file, at.record, ids, changes);
    const csv = files.get(at.file);
    const removed = csv.removeLines(csv.rows.filter(r => !r.blank && ids.has(r.record._id)).map(r => r.index));
    changes.push({ file: `src/source/${at.file}`, removed });
    files.saveAll(dryRun);
    return writeResult({
        action: `delete field ${field}${ids.size > 1 ? ` with ${ids.size - 1} part(s)` : ''}`,
        changes,
        warnings: ['After publication the removed concepts are marked adms:status Withdrawn by generate_skos.'],
        dryRun,
    });
}

export function reorderFields({ step, parent, order, dryRun = true }: { step: string; parent?: string; order: string[]; dryRun?: boolean }): WriteResult {
    const repo = new Repo();
    const scheme = resolveStep(repo, step);
    const siblings = siblingsOf(repo, scheme.record._id, parent);
    const ids = siblings.map(s => s._id);
    const missing = ids.filter(id => !order.includes(id));
    const unknown = order.filter(id => !ids.includes(id));
    if (missing.length || unknown.length || new Set(order).size !== order.length) {
        throw new ValidationError(
            `order must list every field ${parent ? `of ${parent}` : `at the top of ${scheme.record._id}`} exactly once: ${ids.join(', ')}` +
            `${missing.length ? `\nmissing: ${missing.join(', ')}` : ''}${unknown.length ? `\nnot siblings: ${unknown.join(', ')}` : ''}`,
        );
    }
    const files = new Files();
    const changes: LineChange[] = [];
    const csv = files.get(scheme.file);
    order.forEach((id, i) => {
        const row = files.row(scheme.file, id)!;
        const update = i === 0 ? { _ui_first: 'true', _ui_after: '' } : { _ui_first: '', _ui_after: order[i - 1] };
        files.ensureColumns(scheme.file, update, changes);
        const before = csv.lines[row.index];
        const after = csv.replaceLine(row.index, { ...row.record, ...update });
        if (after !== before) changes.push({ file: `src/source/${scheme.file}`, line: row.index + 1, before, after });
    });
    if (changes.length === 0) throw new ValidationError('The fields are already in this order.');
    const conditional = siblings.filter(s => s.conditionPath && ids.includes(s.conditionPath) &&
        order.indexOf(s._id) < order.indexOf(s.conditionPath)).map(s => s._id);
    files.saveAll(dryRun);
    return writeResult({
        action: `reorder ${order.length} fields in ${scheme.record._id}`,
        changes,
        warnings: conditional.length
            ? [`Conditional fields (${conditional.join(', ')}) must render after their triggers; their requested positions will be adjusted.`]
            : [],
        dryRun,
    });
}

// ---------------------------------------------------------------------------
// Steps and flows
// ---------------------------------------------------------------------------

export function addStep(params: { name: string; prefLabel?: string; definition?: string; file: string; dryRun?: boolean }): WriteResult {
    const { name, prefLabel, definition, file, dryRun = true } = params;
    const repo = new Repo();
    const id = name.includes(':') ? name : `conceptscheme:${name}`;
    const errors: string[] = [];
    const warnings: string[] = [];
    if (prefixOf(id) !== 'conceptscheme' || !/^[a-z][a-z0-9_]*$/.test(id.split(':')[1])) errors.push(`step name '${name}' must be snake_case, e.g. 'operationeel_lucht_emissie'.`);
    else if (!id.split(':')[1].startsWith('operationeel_')) warnings.push('By convention step names start with operationeel_<flow>_.');
    if (repo.byId.has(id)) errors.push(`${id} already exists.`);
    if (prefLabel !== undefined) checkTexts({ prefLabel, definition }, errors, warnings);

    if (!file || !isOperationalFile(file)) errors.push('Give file (an operationeel_*.csv).');
    fail(errors);

    const files = new Files();
    const changes: LineChange[] = [];
    const lines = files.get(file).appendBlock([{ _id: id, _type: 'skos:ConceptScheme', prefLabel: prefLabel?.trim(), definition: definition?.trim() }]);
    warnings.push(`This scheme is not a reporting entry. Only schemes declared in ${reportingEntriesPath} are compiled.`);
    files.saveAll(dryRun);
    return writeResult({
        action: `add step ${id}`, file: `src/source/${file}`, insertedLines: lines, changes, warnings, dryRun,
        use: `Add its fields with add_field step='${id}'.`,
    });
}

export function deleteStep({ step, dryRun = true }: { step: string; dryRun?: boolean }): WriteResult {
    const repo = new Repo();
    const scheme = resolveStep(repo, step);
    const id = scheme.record._id;
    const members = repo.conceptsOf(id).map(c => c.record._id);
    const own = new Set([id, ...members]);
    const references = findReferences([id, ...members], { ignore: ({ row }) => own.has(row.record._id) });
    const errors: string[] = [];
    if (references.length) errors.push(`${id} or its fields are still used; change these rows first:\n${describeReferences(references)}`);
    if (loadReportingEntries(repoRoot(), { required: false }).some(entry => entry.schemeId === id)) {
        errors.push(`${id} is a declared reporting entry; update ${reportingEntriesPath} before deleting it.`);
    }
    fail(errors);

    const files = new Files();
    const changes: LineChange[] = [];
    const csv = files.get(scheme.file);
    const removed = csv.removeLines(csv.rows.filter(r => !r.blank && own.has(r.record._id) && r.record._type).map(r => r.index));
    changes.push({ file: `src/source/${scheme.file}`, removed });
    files.saveAll(dryRun);
    return writeResult({
        action: `delete step ${id} with ${members.length} field(s)`,
        changes,
        warnings: ['After publication the removed concepts are marked adms:status Withdrawn by generate_skos.'],
        dryRun,
    });
}

/**
 * Consolidates operational CSV files without changing published concept IDs.
 * Reporting entries remain distinct and are redirected to the destination file.
 */
export function mergeFlowFiles(params: { target: string; sources: string[]; dryRun?: boolean }): WriteResult {
    const { target, sources, dryRun = true } = params;
    const errors: string[] = [];
    if (!isOperationalFile(target)) errors.push(`'${target}' is not an operationeel_*.csv file.`);
    if (sources.length === 0) errors.push('At least one source file is required.');
    if (new Set(sources).size !== sources.length) errors.push('sources contains duplicate files.');
    if (sources.includes(target)) errors.push('The target file cannot also be a source file.');
    for (const source of sources) {
        if (!isOperationalFile(source)) errors.push(`'${source}' is not an operationeel_*.csv file.`);
    }
    fail(errors);

    const configured = sourceCsvFiles();
    if (!configured.includes(target)) throw new ValidationError(`${target} is not listed in src/source/config.yml.`);
    for (const source of sources) {
        if (!configured.includes(source)) throw new ValidationError(`${source} is not listed in src/source/config.yml.`);
        if (!fs.existsSync(path.join(sourceDir(), source))) throw new ValidationError(`src/source/${source} does not exist.`);
    }
    const targetPath = path.join(sourceDir(), target);
    if (!fs.existsSync(targetPath)) throw new ValidationError(`src/source/${target} does not exist.`);

    const repo = new Repo();
    const entries = loadReportingEntries(repoRoot(), { required: false });
    const sourceRows = sources.map(source => {
        const csv = openCsv(source);
        const rows = csv.rows.filter(row => !row.blank);
        if (rows.length === 0) throw new ValidationError(`src/source/${source} has no concepts to merge.`);
        for (const entry of entries.filter(item => item.file === source)) {
            if (repo.byId.get(entry.schemeId)?.file !== source) {
                throw new ValidationError(`${entry.schemeId} is not a concept scheme in src/source/${source}.`);
            }
        }
        return { source, csv, rows };
    });

    const targetIds = new Set(openCsv(target).records.map(row => row._id).filter(Boolean));
    const incomingIds = new Set<string>();
    for (const { source, rows } of sourceRows) {
        for (const row of rows) {
            const id = row.record._id;
            if (!id) throw new ValidationError(`src/source/${source} contains a row without _id at line ${row.index + 1}.`);
            if (targetIds.has(id) || incomingIds.has(id)) throw new ValidationError(`${id} already exists in the target or another source file.`);
            incomingIds.add(id);
        }
    }

    const files = new Files();
    const changes: LineChange[] = [];
    const targetCsv = files.get(target);
    const insertedLines: string[] = [];
    for (const { source, csv, rows } of sourceRows) {
        files.ensureHeader(target, csv.header, changes);
        const lines = targetCsv.appendBlock(rows.map(row => row.record));
        insertedLines.push(...lines);
        changes.push({ file: `src/source/${source}`, removed: csv.lines.slice(1), note: `remove this source file after moving its concepts` });
    }

    const configPath = path.join(sourceDir(), 'config.yml');
    const configLines = fs.readFileSync(configPath, 'utf8').split('\n');
    const configSourceRows = new Map<string, { index: number; line: string }>();
    for (const source of sources) {
        const matches = configLines.flatMap((line, index) => /^\s*-\s*(\S+)\s*$/.exec(line)?.[1] === source ? [index] : []);
        if (matches.length !== 1) throw new ValidationError(`Expected exactly one config.yml source entry for ${source}; found ${matches.length}.`);
        const index = matches[0];
        configSourceRows.set(source, { index, line: configLines[index] });
    }
    for (const source of sources) {
        const row = configSourceRows.get(source)!;
        changes.push({ file: 'src/source/config.yml', line: row.index + 1, removed: [row.line], note: `remove ${source} from source.codelijst_csv` });
    }
    const removedConfigLines = new Set([...configSourceRows.values()].map(row => row.index));
    const remainingConfigLines = configLines.filter((_line, index) => !removedConfigLines.has(index));

    const updatedEntries = entries.map(entry => sources.includes(entry.file) ? { ...entry, file: target } : entry);
    for (const [index, entry] of entries.entries()) {
        const updated = updatedEntries[index];
        if (updated.file !== entry.file) {
            changes.push({
                file: reportingEntriesPath,
                before: JSON.stringify(entry),
                after: JSON.stringify(updated),
                note: `keep reporting entry ${entry.slug} while pointing it at ${target}`,
            });
        }
    }

    if (!dryRun) {
        files.saveAll(false);
        fs.writeFileSync(configPath, remainingConfigLines.join('\n'), 'utf8');
        fs.writeFileSync(path.join(repoRoot(), reportingEntriesPath), `${JSON.stringify(updatedEntries, null, 2)}\n`, 'utf8');
        for (const source of sources) fs.unlinkSync(path.join(sourceDir(), source));
    }

    return writeResult({
        action: `merge ${sources.join(', ')} into ${target}`,
        file: `src/source/${target}`,
        insertedLines,
        changes,
        otherChanges: ['Concept IDs and reporting-entry slugs remain unchanged; source files are removed from config.yml and disk.'],
        dryRun,
    });
}

export function addFlow(params: { code: string; prefLabel: string; definition?: string; stepLabel?: string; dryRun?: boolean }): WriteResult {
    const { code, prefLabel, definition, stepLabel, dryRun = true } = params;
    const repo = new Repo();
    const errors: string[] = [];
    const warnings: string[] = [];
    if (!/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(code)) errors.push(`code '${code}' must be lowercase with single internal hyphens, e.g. 'zelfcontrole-lucht'.`);
    checkTexts({ prefLabel, definition }, errors, warnings);
    const base = code.replace(/-/g, '_');
    const file = `operationeel_${base}.csv`;
    const schemeId = `conceptscheme:operationeel_${base}`;
    const prefixUri = `${CONCEPT_BASE}operationeel-${code}/`;
    if (repo.byId.has(schemeId)) errors.push(`${schemeId} already exists.`);
    if (fs.existsSync(path.join(sourceDir(), file))) errors.push(`src/source/${file} already exists.`);
    if (isDeclaredPrefix(code)) errors.push(`prefix '${code}:' is already declared; choose another code.`);
    if (contextTerms().has(code)) errors.push(`'${code}' is a term in context.json and cannot be used as prefix (like status → statustype); choose another code.`);
    const entries = loadReportingEntries(repoRoot(), { required: false });
    const entry = { file, schemeId, slug: code, label: prefLabel.trim() };
    if (entries.some(item => item.file === file || item.schemeId === schemeId || item.slug === code ||
        item.label.toLowerCase() === entry.label.toLowerCase())) {
        errors.push(`Reporting entry ${code} or label '${entry.label}' already exists in ${reportingEntriesPath}.`);
    }
    if (stepLabel !== undefined) checkTexts({ prefLabel: stepLabel, definition }, errors, warnings);
    fail(errors);

    const changes: LineChange[] = [];
    const header = OPERATIONAL_HEADER.join(',');
    const blank = ','.repeat(OPERATIONAL_HEADER.length - 1);
    const schemeRow: CsvInput = { _id: schemeId, _type: 'skos:ConceptScheme', prefLabel: (stepLabel ?? prefLabel).trim(), definition: definition?.trim() };
    const schemeLine = OPERATIONAL_HEADER.map(column => escapeCsvField(schemeRow[column])).join(',');
    const otherChanges: string[] = [`create src/source/${file}`];

    const manifest = path.join(repoRoot(), reportingEntriesPath);
    const entryLine = JSON.stringify(entry);
    changes.push({ file: reportingEntriesPath, after: entryLine, note: 'register the reporting entry' });

    const configPath = path.join(sourceDir(), 'config.yml');
    const config = fs.readFileSync(configPath, 'utf8').split('\n');
    const lastOperational = config.map((l, i) => (/^\s+- operationeel_.*\.csv\s*$/.test(l) ? i : -1)).filter(i => i >= 0).at(-1);
    if (lastOperational === undefined) throw new ValidationError('Could not find the operationeel_*.csv entries in config.yml.');
    const indent = /^(\s+)-/.exec(config[lastOperational])![1];
    otherChanges.push(`src/source/config.yml: add ${file} to source.codelijst_csv`, `src/source/config.yml and README.md: declare prefix ${code}: ${prefixUri}`);

    if (!dryRun) {
        fs.writeFileSync(path.join(sourceDir(), file), `${header}\n${schemeLine}\n${blank}\n`, 'utf8');
        config.splice(lastOperational + 1, 0, `${indent}- ${file}`);
        fs.writeFileSync(configPath, config.join('\n'), 'utf8');
        declarePrefix({ prefix: code, uri: prefixUri });
        fs.mkdirSync(path.dirname(manifest), { recursive: true });
        fs.writeFileSync(manifest, JSON.stringify([...entries, entry], null, 2) + '\n', 'utf8');
    }
    return writeResult({
        action: `add flow ${schemeId}`, file: `src/source/${file}`, insertedLines: [header, schemeLine], changes, otherChanges, warnings, dryRun,
        use: `Add the fields of the first step with add_field step='${schemeId}' (ids get the prefix '${code}:'), and further steps with add_step.`,
    });
}

// ---------------------------------------------------------------------------
// Option lists
// ---------------------------------------------------------------------------

/** File with the option lists shared by the flows. */
export const FLOW_LISTS_FILE = 'operationeel_misc.csv';

/**
 * A collection of published concepts (e.g. CSOR variabelen) in operationeel_misc.csv, for use as codeList of a
 * field. With `extend`, members are added to an existing collection there.
 */
export function addFlowCollection(params: {
    name: string;
    prefLabel?: string;
    definition?: string;
    members: string[];
    extend?: boolean;
    dryRun?: boolean;
}): WriteResult {
    const { name, prefLabel, definition, members, extend = false, dryRun = true } = params;
    const repo = new Repo();
    const listId = name.includes(':') ? name : `collectie:${name}`;
    const errors: string[] = [];
    const warnings: string[] = [];
    if (prefixOf(listId) !== 'collectie') errors.push("A collection id must use the 'collectie:' prefix.");
    else if (!FIELD_CODE.test(listId.split(':')[1])) errors.push(`name '${listId.split(':')[1]}' must be lowercase (a-z, 0-9, _ or -).`);

    const existing = repo.byId.get(listId);
    const current = existing ? repo.listMembers(listId).map(m => m.id) : [];
    if (extend) {
        if (!existing || existing.file !== FLOW_LISTS_FILE || existing.record._type !== 'skos:Collection') errors.push(`extend=true but ${listId} is not a collection in ${FLOW_LISTS_FILE}.`);
    } else {
        if (existing) errors.push(`${listId} already exists in ${existing.file}; pass extend=true to add members to it.`);
        checkTexts({ prefLabel, definition }, errors, warnings);
    }
    if (members.length === 0) errors.push('A collection needs at least one member (CURIE or URL of an existing, published concept).');
    for (const member of members) {
        checkReference(member, 'member', errors);
        if (current.includes(member)) errors.push(`${member} is already a member of ${listId}.`);
    }
    if (new Set(members).size !== members.length) errors.push('members contains duplicates.');
    fail(errors);

    const files = new Files();
    const changes: LineChange[] = [];
    const rows: CsvInput[] = members.map(member => ({ _id: member, collections: listId }));
    files.ensureColumns(FLOW_LISTS_FILE, rows[0], changes);
    const csv = files.get(FLOW_LISTS_FILE);
    let lines: string[];
    if (extend) {
        const last = csv.rows.filter(r => !r.blank && (r.record._id === listId || splitValues(r.record.collections).includes(listId))).at(-1)!;
        lines = csv.insertAfter(last.index, rows);
    } else {
        lines = csv.appendBlock([{ _id: listId, _type: 'skos:Collection', prefLabel: prefLabel?.trim(), definition: definition?.trim() }, ...rows]);
    }
    files.saveAll(dryRun);
    return writeResult({
        action: `${extend ? 'extend' : 'add'} collection ${listId}`, file: `src/source/${FLOW_LISTS_FILE}`, insertedLines: lines, changes, warnings, dryRun,
        use: `Reference it from add_field/update_flow_item with codeList=['${listId}'], or unit=['${listId}'] for a collection of numeric units.`,
    });
}

/**
 * A local option scheme in operationeel_misc.csv. Unlike a collection, its
 * concepts are authored here rather than referenced by URI.
 */
export function addFlowSelectionList(params: {
    name: string;
    prefix: string;
    prefLabel?: string;
    definition?: string;
    concepts: Array<{ code: string; prefLabel: string; definition: string }>;
    extend?: boolean;
    dryRun?: boolean;
}): WriteResult {
    const { name, prefix, prefLabel, definition, concepts, extend = false, dryRun = true } = params;
    const repo = new Repo();
    const listName = name.replace(/^operationeel_/, '');
    const listId = `conceptscheme:operationeel_${listName}`;
    const prefixUri = `${CONCEPT_BASE}operationeel-${prefix.replace(/_/g, '-')}/`;
    const errors: string[] = [];
    const warnings: string[] = [];

    if (!FIELD_CODE.test(listName)) errors.push(`name '${listName}' must be lowercase snake_case (a-z, 0-9, _ or -).`);
    if (!FIELD_CODE.test(prefix)) errors.push(`prefix '${prefix}:' must be lowercase (a-z, 0-9, _ or -).`);
    if (prefixOf(listId) !== 'conceptscheme' || !/^conceptscheme:operationeel_[a-z][a-z0-9_-]*$/.test(listId)) {
        errors.push(`list id '${listId}' must be conceptscheme:operationeel_<name>.`);
    }
    const existing = repo.byId.get(listId);
    if (extend) {
        if (!existing || existing.file !== FLOW_LISTS_FILE || existing.record._type !== 'skos:ConceptScheme') {
            errors.push(`${listId} must be an existing concept scheme in ${FLOW_LISTS_FILE}.`);
        }
        const members = repo.conceptsOf(listId);
        if (members.some(member => prefixOf(member.record._id) !== prefix)) {
            errors.push(`${listId} contains options with a different prefix than '${prefix}:'.`);
        }
        if (!Object.hasOwn(declaredPrefixes(), prefix)) errors.push(`prefix '${prefix}:' must already be declared.`);
    } else if (existing) errors.push(`${listId} already exists in ${existing.file}.`);

    const prefixes = declaredPrefixes();
    if (Object.hasOwn(prefixes, prefix) && prefixes[prefix] !== prefixUri) {
        errors.push(`prefix '${prefix}:' is already declared with a different namespace.`);
    }
    if (isDeclaredPrefix(prefix) && !Object.hasOwn(prefixes, prefix)) {
        errors.push(`prefix '${prefix}:' is reserved; choose a new local prefix.`);
    }
    if (!extend && (!prefLabel || !definition)) errors.push('prefLabel and definition are required when creating a list.');
    if (extend && (prefLabel !== undefined || definition !== undefined)) errors.push('Do not supply list labels or definitions when extending a list.');
    if (!extend && prefLabel && definition) checkTexts({ prefLabel, definition }, errors, warnings);
    if (concepts.length === 0) errors.push('A selection list needs at least one option.');
    const codes = new Set<string>();
    for (const concept of concepts) {
        if (!FIELD_CODE.test(concept.code)) errors.push(`option code '${concept.code}' must be lowercase snake_case (a-z, 0-9, _ or -).`);
        if (codes.has(concept.code)) errors.push(`option code '${concept.code}' is duplicated.`);
        codes.add(concept.code);
        const id = `${prefix}:${concept.code}`;
        if (repo.byId.has(id)) errors.push(`${id} already exists in ${repo.byId.get(id)?.file}.`);
        checkTexts({ prefLabel: concept.prefLabel, definition: concept.definition }, errors, warnings);
    }
    fail(errors);

    const files = new Files();
    const csv = files.get(FLOW_LISTS_FILE);
    const rows: CsvInput[] = concepts.map(concept => ({
            _id: `${prefix}:${concept.code}`,
            _type: 'skos:Concept',
            topConceptOf: listId,
            inScheme: listId,
            prefLabel: concept.prefLabel.trim(),
            definition: concept.definition.trim(),
        }));
    let insertedLines: string[];
    if (extend) {
        const members = csv.rows.filter(row => row.record._id === listId || row.record.inScheme === listId);
        insertedLines = csv.insertAfter(Math.max(...members.map(row => row.index)), rows);
    } else {
        insertedLines = csv.appendBlock([
            { _id: listId, _type: 'skos:ConceptScheme', prefLabel: prefLabel?.trim(), definition: definition?.trim() },
            ...rows,
        ]);
    }
    files.saveAll(dryRun);

    const otherChanges = Object.hasOwn(prefixes, prefix)
        ? []
        : [`src/source/config.yml and README.md: declare prefix ${prefix}: ${prefixUri}`];
    if (!dryRun && !Object.hasOwn(prefixes, prefix)) {
        declarePrefix({ prefix, uri: prefixUri });
    }
    return writeResult({
        action: `${extend ? 'extend' : 'add'} inline selection list ${listId}`,
        file: `src/source/${FLOW_LISTS_FILE}`,
        insertedLines,
        otherChanges,
        warnings,
        codeListId: listId,
        use: `Use codeList=['${listId}'] on an operational field.`,
        dryRun,
    });
}
