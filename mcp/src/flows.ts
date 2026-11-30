// Operationele gegevens: reporting entries and fields in operationeel_*.csv.
// See "Operationele gegevens" in the
// repository README for the semantics:
// - reporting entries are declared in poc/reporting-entries.json;
// - the concepts of a step (concept scheme) are its fields;
// - broaderPartitive makes a field part of a composite field;
// - conditionPath/conditionValue make a field visible only for a given value;
// - related links alternative conditional variants, not merged schema properties;
// - _ui_first/_ui_after order sibling fields (as ui-sort.ts in the POC does).

import fs from 'node:fs';
import type { CsvRecord } from './csv.js';
import { isDeclaredPrefix, openCsv, prefixOf, repoRoot, sourceCsvFiles, sourceDir, splitValues, SYSTEMS, systemNames } from './repo.js';
import { LIST_TYPES, NUMERIC_DATATYPES, ValidationError } from './rules.js';
import { loadReportingEntries } from '../../scripts/reporting-entries.mjs';
import { loadPublishedLabels } from '../../scripts/published-labels.mjs';

const PROPERTY_PREFIXES: ReadonlySet<string> = new Set(SYSTEMS.map(system => systemNames(system).propertyPrefix));

/** Datatypes used for operational fields (the generic ones plus a period). */
export const OPERATIONAL_DATATYPES = [
    'xsd:string', 'xsd:decimal', 'xsd:integer', 'xsd:boolean', 'xsd:date', 'xsd:dateTime', 'xsd:duration', 'dcterms:temporal',
] as const;

export function isOperationalFile(file: string): boolean {
    return /^operationeel_.*\.csv$/.test(file);
}

export function operationalFiles(): string[] {
    return sourceCsvFiles().filter(isOperationalFile);
}

export interface Located {
    file: string;
    /** 1-based line number in the CSV. */
    line: number;
    record: CsvRecord;
}

/** All rows of all source CSVs, indexed for the flow questions. */
export class Repo {
    readonly rows: Located[] = [];
    readonly byId = new Map<string, Located>();
    readonly publishedLabels = loadPublishedLabels(repoRoot());

    constructor() {
        for (const file of sourceCsvFiles()) {
            let csv;
            try {
                csv = openCsv(file);
            } catch {
                continue;
            }
            for (const row of csv.rows.filter(r => !r.blank)) {
                const located = { file, line: row.index + 1, record: row.record };
                this.rows.push(located);
                if (row.record._type && !this.byId.has(row.record._id)) this.byId.set(row.record._id, located);
            }
        }
    }

    label(id: string): string | undefined {
        return this.byId.get(id)?.record.prefLabel || this.publishedLabels.concepts[id]?.label || undefined;
    }

    isScheme(id: string): boolean {
        return this.byId.get(id)?.record._type === 'skos:ConceptScheme';
    }

    isList(id: string): boolean {
        return LIST_TYPES.includes(this.byId.get(id)?.record._type ?? '');
    }

    /** Concepts in a scheme (inScheme), in CSV order. */
    conceptsOf(scheme: string): Located[] {
        return this.rows.filter(r => r.record.inScheme === scheme && r.record._type === 'skos:Concept');
    }

    /** Options of a concept scheme or members of a collection defined in this repo. */
    listMembers(list: string): Array<{ id: string; label?: string }> {
        const type = this.byId.get(list)?.record._type;
        const rows = type === 'skos:Collection'
            ? this.rows.filter(r => splitValues(r.record.collections).includes(list))
            : this.rows.filter(r => r.record.inScheme === list && r.record._type === 'skos:Concept');
        return rows.map(r => ({ id: r.record._id, label: r.record.prefLabel || this.label(r.record._id) }));
    }

    /**
     * A step has fields (datatype, code list, selection or parts);
     * a scheme whose concepts have none of these is a list of options.
     */
    isStep(scheme: string): boolean {
        return this.conceptsOf(scheme).some(c => {
            const r = c.record;
            return Boolean(r.relevantDataType || r.relevantCodeList || r.relevantRiepr || r.relevantClass || r.broaderPartitive);
        });
    }

    /** Concept schemes defined in operationeel_*.csv. */
    operationalSchemes(): Located[] {
        return this.rows.filter(r => isOperationalFile(r.file) && r.record._type === 'skos:ConceptScheme');
    }
}

// ---------------------------------------------------------------------------
// UI ordering (same rules as poc-flow-operationeel/src/services/ui-sort.ts)
// ---------------------------------------------------------------------------

function sortByUiOrder(fields: CsvRecord[]): CsvRecord[] {
    if (fields.length <= 1) return [...fields];
    const ids = new Set(fields.map(f => f._id));
    const first = fields.filter(f => f._ui_first === 'true');
    const ordered = fields.filter(f => f._ui_first !== 'true' && f._ui_after && ids.has(f._ui_after));
    const free = fields.filter(f => !first.includes(f) && !ordered.includes(f));

    // Kahn's algorithm over the _ui_after edges within `ordered`, stable on CSV order.
    const position = new Map(fields.map((f, i) => [f._id, i]));
    const pending = new Set(ordered.map(f => f._id));
    const sorted: CsvRecord[] = [];
    let progress = true;
    while (pending.size > 0 && progress) {
        progress = false;
        const ready = ordered
            .filter(f => pending.has(f._id) && !pending.has(f._ui_after))
            .sort((a, b) => (position.get(a._id) ?? 0) - (position.get(b._id) ?? 0));
        for (const f of ready) {
            pending.delete(f._id);
            sorted.push(f);
            progress = true;
        }
    }
    // A cycle leaves fields pending: keep them in CSV order (validate_flows reports it).
    sorted.push(...ordered.filter(f => pending.has(f._id)));
    return [...first, ...sorted, ...free];
}

/** Sibling fields in display order; fields shown on a condition come after their trigger. */
export function uiOrder(fields: CsvRecord[]): CsvRecord[] {
    const byId = new Map(fields.map(field => [field._id, field]));
    const visiting = new Set<string>();
    const done = new Set<string>();
    const ordered: CsvRecord[] = [];
    const append = (field: CsvRecord): void => {
        if (done.has(field._id)) return;
        if (visiting.has(field._id)) throw new ValidationError(`Cyclic UI/condition ordering at ${field._id}.`);
        visiting.add(field._id);
        for (const id of [field._ui_after, field.conditionPath]) {
            const previous = byId.get(id);
            if (previous) append(previous);
        }
        visiting.delete(field._id);
        done.add(field._id);
        ordered.push(field);
    };
    sortByUiOrder(fields).forEach(append);
    return ordered;
}

// ---------------------------------------------------------------------------
// UI description of a step
// ---------------------------------------------------------------------------

export type Control =
    | 'group' | 'select' | 'multiselect' | 'feature-picker' | 'structural-picker' | 'structural-property'
    | 'checkbox' | 'date' | 'date-time' | 'date-range' | 'number' | 'duration' | 'text' | 'label-only';

const CONTROL_BY_DATATYPE: Record<string, Control> = {
    'xsd:boolean': 'checkbox',
    'xsd:date': 'date',
    'xsd:dateTime': 'date-time',
    'dcterms:temporal': 'date-range',
    'xsd:decimal': 'number',
    'xsd:integer': 'number',
    'xsd:double': 'number',
    'xsd:float': 'number',
    'xsd:duration': 'duration',
    'xsd:string': 'text',
};

interface Reference {
    id: string;
    label?: string;
    symbol?: string;
}

export interface UiField {
    id: string;
    label: string;
    definition?: string;
    note?: string;
    /** How a form renders the field (as in the POC with @domg-wc components). */
    control: Control;
    required?: true;
    /** May be added several times ("toevoegen" button; rendered once when also required). */
    repeatable?: true;
    hidden?: true;
    datatype?: string;
    /** Allowed range of a numeric value (minValue/maxValue). */
    range?: { min?: number; max?: number };
    /** Fixed unit, or the units to choose from. */
    unit?: { fixed?: Reference; choose?: Reference[]; from?: string };
    /** Options of a select; `from` is the code list. Options of published lists elsewhere are not listed. */
    options?: { from: string; items?: Reference[]; published?: true };
    /** Systems (or system types) to pick from, for pickers. */
    selects?: Reference[];
    /** Shown only when another field has a given value. */
    visibleWhen?: { field: string; fieldLabel?: string; equals: string; equalsLabel?: string };
    /** Alternative variants; generated schemas keep distinct conditional properties. */
    variantOf?: Reference[];
    /** Data model mapping. */
    semantics?: Record<string, string | string[]>;
    /** Raw ordering annotations. */
    order?: { first?: true; after?: string };
    parts?: UiField[];
    /** Problems that make the field unusable in a form. */
    issues?: string[];
}

function refs(repo: Repo, ids: string[]): Reference[] {
    return ids.map(id => ({
        id, label: repo.label(id),
        ...(repo.publishedLabels.concepts[id]?.symbol ? { symbol: repo.publishedLabels.concepts[id].symbol } : {}),
    }));
}

export function describeField(repo: Repo, field: Located, all: Located[]): UiField {
    const r = field.record;
    const children = uiOrder(all.filter(c => c.record.broaderPartitive === r._id).map(c => c.record))
        .map(c => all.find(a => a.record === c)!);
    const codeList = splitValues(r.relevantCodeList);
    const riepr = splitValues(r.relevantRiepr);
    const units = splitValues(r.relevantUnit);
    const issues: string[] = [];

    let control: Control;
    if (children.length > 0 && !r.relevantDataType && codeList.length === 0) control = 'group';
    else if (codeList.length > 0) control = r.isMultiselect === 'true' ? 'multiselect' : 'select';
    else if (riepr.length > 0 && !r.relevantDataType) {
        const eigenschap = riepr.some(id => PROPERTY_PREFIXES.has(prefixOf(id) ?? ''));
        control = eigenschap ? 'structural-property' : ['sosa:FeatureOfInterest', 'sosa-2023:FeatureOfInterest']
            .includes(r.relevantClass) ? 'feature-picker' : 'structural-picker';
    } else if (r.relevantDataType) control = CONTROL_BY_DATATYPE[r.relevantDataType] ?? 'text';
    else {
        control = 'label-only';
        issues.push('no datatype, code list, selection or parts: there is nothing to fill in');
    }

    const ui: UiField = {
        id: r._id,
        label: r.prefLabel,
        definition: r.definition || undefined,
        note: r.note || undefined,
        control,
        required: r.isVerplicht === 'true' || undefined,
        repeatable: r.isMeervoudig === 'true' || undefined,
        hidden: r.isOnzichtbaar === 'true' || undefined,
        datatype: r.relevantDataType || undefined,
    };
    if (units.length === 1 && !repo.isList(units[0])) ui.unit = { fixed: refs(repo, units)[0] };
    else if (units.length === 1) ui.unit = { from: units[0], choose: refs(repo, repo.listMembers(units[0]).map(m => m.id)) };
    else if (units.length > 1) ui.unit = { choose: refs(repo, units) };
    for (const unit of units) if (/TODO/i.test(unit)) issues.push(`unit is a placeholder (${unit})`);
    const unitChoices = ui.unit?.choose ?? (ui.unit?.fixed ? [ui.unit.fixed] : []);
    if (unitChoices.some(unit => unit.id.startsWith('csor_') && !unit.label)) {
        issues.push('Published unit labels are unavailable in the shared CSOR snapshot; run sync:csor. Unit IDs are unchanged.');
    }
    const min = r.minValue === '' || r.minValue === undefined ? undefined : Number(r.minValue);
    const max = r.maxValue === '' || r.maxValue === undefined ? undefined : Number(r.maxValue);
    if ((min !== undefined && !Number.isFinite(min)) || (max !== undefined && !Number.isFinite(max))) {
        issues.push('minValue or maxValue is not a number');
    } else if (min !== undefined || max !== undefined) {
        ui.range = { ...(min !== undefined ? { min } : {}), ...(max !== undefined ? { max } : {}) };
    }
    if (codeList.length > 0) {
        const list = codeList[0];
        ui.options = repo.isList(list)
            ? { from: list, items: repo.listMembers(list) }
            : { from: list, published: true };
        if (/TODO/i.test(list)) issues.push(`code list is a placeholder (${list})`);
    }
    if (riepr.length > 0) ui.selects = refs(repo, riepr);
    if (r.conditionPath) {
        ui.visibleWhen = {
            field: r.conditionPath,
            fieldLabel: repo.label(r.conditionPath),
            equals: r.conditionValue,
            equalsLabel: repo.label(r.conditionValue),
        };
    }
    const related = splitValues(r.related);
    if (related.length) ui.variantOf = refs(repo, related);
    const semantics: Record<string, string | string[]> = {};
    for (const key of ['relevantClass', 'relevantFeatureClass', 'relevantObservation', '_table_workbook', '_table_sheet', '_table_key',
        'ultimateFeatureOfInterestSource', 'observedProperty', 'relation', 'kwantiteitsAspect', 'drager', 'soortWaartbepaling', 'variabele']) {
        if (r[key]) semantics[key] = splitValues(r[key]).length > 1 ? splitValues(r[key]) : r[key];
    }
    if (Object.keys(semantics).length) ui.semantics = semantics;
    if (r._ui_first === 'true' || r._ui_after) ui.order = { first: r._ui_first === 'true' || undefined, after: r._ui_after || undefined };
    if (children.length) ui.parts = children.map(c => describeField(repo, c, all));
    if (issues.length) ui.issues = issues;
    return ui;
}

function stepFields(repo: Repo, scheme: string): UiField[] {
    const all = repo.conceptsOf(scheme);
    const ids = new Set(all.map(a => a.record._id));
    const top = all.filter(a => !a.record.broaderPartitive || !ids.has(a.record.broaderPartitive));
    return uiOrder(top.map(t => t.record)).map(rec => describeField(repo, all.find(a => a.record === rec)!, all));
}

/** Resolves a scheme by id or by a name such as "operationeel_lucht_bron" or "lucht_bron". */
function resolveScheme(repo: Repo, step: string): Located {
    const candidates = step.includes(':') ? [step] : [`conceptscheme:${step}`, `conceptscheme:operationeel_${step}`];
    for (const id of candidates) {
        const found = repo.byId.get(id);
        if (found?.record._type === 'skos:ConceptScheme' && isOperationalFile(found.file)) return found;
    }
    throw new ValidationError(`'${step}' is not a step (concept scheme) in an operationeel_*.csv file. Use list_flows or get_flow to find the steps.`);
}

export function getStep({ step }: { step: string }) {
    const repo = new Repo();
    const scheme = resolveScheme(repo, step);
    const id = scheme.record._id;
    const usedAsList = repo.rows.filter(r => splitValues(r.record.relevantCodeList).includes(id)).map(r => r.record._id);
    return {
        id,
        label: scheme.record.prefLabel || undefined,
        file: `src/source/${scheme.file}`,
        reportingEntry: loadReportingEntries(repoRoot(), { required: false }).find(entry => entry.schemeId === id),
        usedAsCodeListBy: usedAsList.length ? usedAsList : undefined,
        fields: stepFields(repo, id),
        legend: CONTROL_LEGEND,
    };
}

const CONTROL_LEGEND: Record<Control, string> = {
    group: 'Composite field: a group of its parts (vl-form-grid); with repeatable a "toevoegen" button per copy.',
    select: 'Dropdown (vl-select) with the options of the code list.',
    multiselect: 'Multi-select dropdown (vl-select multiple).',
    'feature-picker': 'Select the system(s) (sosa:FeatureOfInterest) active in the production year on which to report.',
    'structural-picker': 'Select systems of the given types (relevantRiepr) active in the production year.',
    'structural-property': 'Value taken from a structural eigenschap of the selected system (relevantRiepr points to an eigenschap).',
    checkbox: 'Checkbox (vl-checkbox).',
    date: 'Date picker (vl-datepicker).',
    'date-time': 'Date and time picker (vl-datepicker type="date-time").',
    'date-range': 'Period picker (vl-datepicker type="range").',
    number: 'Number input (vl-input-field type="number"), with the unit as suffix or a unit dropdown.',
    duration: 'Duration input dd:hh:mm:ss (vl-input-field with pattern).',
    text: 'Text input (vl-input-field).',
    'label-only': 'Nothing to fill in (incomplete definition).',
};

// ---------------------------------------------------------------------------
// Flows
// ---------------------------------------------------------------------------

function outlineField(field: UiField, indent: string): string[] {
    const flags = [
        field.control,
        field.required && 'verplicht',
        field.repeatable && 'meervoudig',
        field.hidden && 'onzichtbaar',
        field.unit?.fixed && `eenheid ${field.unit.fixed.label ?? field.unit.fixed.id}`,
        field.unit?.choose && 'eenheid kiezen',
        field.range && `bereik ${[
            field.range.min !== undefined ? `vanaf ${field.range.min}` : undefined,
            field.range.max !== undefined ? `tot ${field.range.max}` : undefined,
        ].filter(Boolean).join(' ')}`,
        field.options && `opties uit ${field.options.from}`,
        field.selects && `kies uit ${field.selects.map(s => s.label ?? s.id).join(', ')}`,
    ].filter(Boolean).join(', ');
    let line = `${indent}- ${field.label} (${flags})`;
    if (field.visibleWhen) line += ` [enkel als ${field.visibleWhen.fieldLabel ?? field.visibleWhen.field} = ${field.visibleWhen.equalsLabel ?? field.visibleWhen.equals}]`;
    if (field.issues) line += ` ⚠ ${field.issues.join('; ')}`;
    return [line, ...(field.parts ?? []).flatMap(p => outlineField(p, `${indent}  `))];
}

export function listFlows() {
    const repo = new Repo();
    const reportingEntries = loadReportingEntries(repoRoot(), { required: false }).map(entry => ({
        ...entry,
        valid: repo.byId.get(entry.schemeId)?.file === entry.file && repo.isScheme(entry.schemeId),
    }));
    const codeLists = new Set(repo.rows.flatMap(r => [...splitValues(r.record.relevantCodeList), ...splitValues(r.record.relevantUnit)]));
    const registered = new Set(reportingEntries.filter(entry => entry.valid).map(entry => entry.schemeId));
    const summary = (s: Located) => ({ id: s.record._id, label: s.record.prefLabel || undefined, file: `src/source/${s.file}` });
    const unregisteredSteps = repo.operationalSchemes()
        .filter(s => repo.isStep(s.record._id) && !registered.has(s.record._id)).map(summary);
    const lists = repo.operationalSchemes().filter(s => !repo.isStep(s.record._id));
    const unregistered = fs.readdirSync(sourceDir()).filter(f => isOperationalFile(f) && !sourceCsvFiles().includes(f));
    return {
        reportingEntries: reportingEntries.map(entry => ({
            ...entry,
            steps: entry.valid ? [{ id: entry.schemeId, label: repo.label(entry.schemeId) }] : [],
        })),
        stepsWithoutReportingEntry: unregisteredSteps.length ? unregisteredSteps : undefined,
        optionLists: lists.filter(s => codeLists.has(s.record._id)).map(summary),
        unusedOptionLists: lists.filter(s => !codeLists.has(s.record._id)).map(summary),
        filesNotInConfig: unregistered.length ? unregistered : undefined,
        note: 'Reporting entries are declared in poc/reporting-entries.json. Each entry selects one concept scheme. Entry presence does not prove schema/ODS readiness. Use get_flow for the outline and get_step for the source fields.',
    };
}

export function getFlow({ flow }: { flow: string }) {
    const repo = new Repo();
    const query = flow.trim().toLowerCase();
    const reportingEntry = loadReportingEntries(repoRoot(), { required: false }).find(entry =>
        [entry.schemeId, entry.slug, entry.label].some(value => value.toLowerCase() === query));
    if (reportingEntry && (!repo.isScheme(reportingEntry.schemeId) || repo.byId.get(reportingEntry.schemeId)?.file !== reportingEntry.file)) {
        throw new ValidationError(`Invalid reporting entry ${reportingEntry.schemeId}: expected a concept scheme in ${reportingEntry.file}.`);
    }
    const scheme = resolveScheme(repo, reportingEntry?.schemeId ?? flow);
    const id = scheme.record._id;
    const details = [{
        number: 1, id, label: scheme.record.prefLabel || undefined,
        file: `src/source/${scheme.file}`, fields: stepFields(repo, id),
    }];
    const outline = [
        reportingEntry ? `Rapporteringsingang: ${reportingEntry.label} (${reportingEntry.schemeId})`
            : `Conceptschema: ${id} (geen rapporteringsingang)`,
        ...details.flatMap(step => [
            '',
            `Stap ${step.number}: ${step.label ? `${step.label} (${step.id})` : step.id}`,
            ...step.fields.flatMap(f => outlineField(f, '  ')),
        ]),
    ].join('\n');
    return {
        reportingEntry,
        outline,
        steps: details,
    };
}

export function getOperationalConcept({ concept }: { concept: string }) {
    const repo = new Repo();
    const located = repo.byId.get(concept) ?? repo.rows.find(r => isOperationalFile(r.file) && r.record._type === 'skos:Concept'
        && (r.record._id.split(':')[1] === concept || r.record.prefLabel?.toLowerCase() === concept.toLowerCase()));
    if (!located || !isOperationalFile(located.file)) {
        throw new ValidationError(`'${concept}' is not a concept in operationeel_*.csv. Use search_codelists to find it.`);
    }
    const r = located.record;
    const record = Object.fromEntries(Object.entries(r).filter(([, v]) => v));
    const incoming = repo.rows
        .filter(x => x.record._id !== r._id)
        .flatMap(x => Object.entries(x.record)
            .filter(([column, value]) => column !== '_id' && splitValues(value).includes(r._id))
            .map(([column]) => ({ id: x.record._id, column, file: `src/source/${x.file}`, line: x.line })));
    const all = r._type === 'skos:Concept' && r.inScheme ? repo.conceptsOf(r.inScheme) : [];
    return {
        file: `src/source/${located.file}`,
        line: located.line,
        record,
        step: r.inScheme || undefined,
        ui: r._type === 'skos:Concept' ? describeField(repo, located, all) : undefined,
        referencedBy: incoming,
    };
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

export function validateFlows() {
    const repo = new Repo();
    const issues: Array<{ level: 'error' | 'warning'; location: string; message: string }> = [];
    const report = (level: 'error' | 'warning', at: Located, message: string) =>
        issues.push({ level, location: `src/source/${at.file}:${at.line}`, message: `${at.record._id}: ${message}` });

    for (const at of repo.rows.filter(r => isOperationalFile(r.file) && r.record._type === 'skos:Concept')) {
        const r = at.record;
        const siblings = repo.conceptsOf(r.inScheme).filter(s => s.record.broaderPartitive === r.broaderPartitive);
        if (r.broaderPartitive && !repo.byId.has(r.broaderPartitive)) report('error', at, `broaderPartitive ${r.broaderPartitive} does not exist.`);
        if (Boolean(r.broaderPartitive) === Boolean(r.topConceptOf)) report('warning', at, 'a field has either topConceptOf (top level) or broaderPartitive (part), not both/neither.');
        if (r.conditionPath && !repo.byId.has(r.conditionPath)) report('error', at, `conditionPath ${r.conditionPath} does not exist.`);
        if (Boolean(r.conditionPath) !== Boolean(r.conditionValue)) report('warning', at, 'conditionPath and conditionValue go together.');
        const key = splitValues(r._table_key);
        if (new Set(key).size !== key.length) report('error', at, '_table_key contains duplicate fields.');
        for (const id of key) {
            const field = repo.byId.get(id)?.record;
            if (!field || field._id === r._id || field.inScheme !== r.inScheme) {
                report('error', at, `_table_key ${id} is not a child field of the same step.`);
            } else {
                let current = field;
                const seen = new Set<string>();
                while (current.broaderPartitive && current.broaderPartitive !== r._id && !seen.has(current._id)) {
                    seen.add(current._id);
                    const parent = repo.byId.get(current.broaderPartitive)?.record;
                    if (!parent) break;
                    current = parent;
                    if (current.isMeervoudig === 'true') report('error', at, `_table_key ${id} crosses an independent repeated record.`);
                }
                if (current.broaderPartitive !== r._id) report('error', at, `_table_key ${id} is not owned by ${r._id}.`);
                if (field.relevantUnit ||
                    repo.rows.some(row => row.record.broaderPartitive === id) ||
                    !(field.relevantDataType || field.relevantRiepr || field.relevantCodeList)) {
                    report('error', at, `_table_key ${id} must be a scalar field or selection.`);
                }
            }
        }
        if (r._ui_after) {
            if (!siblings.some(s => s.record._id === r._ui_after)) report('warning', at, `_ui_after ${r._ui_after} is not a sibling field, so it has no effect.`);
            if (r._ui_first === 'true') report('warning', at, '_ui_first and _ui_after together: _ui_first wins.');
        }
        for (const id of splitValues(r.related)) {
            const other = repo.byId.get(id);
            if (!other) report('error', at, `related ${id} does not exist.`);
            else if (!splitValues(other.record.related).includes(r._id)) report('warning', at, `related ${id} does not list ${r._id} back.`);
        }
        for (const list of splitValues(r.relevantCodeList)) {
            if (/TODO/i.test(list)) report('warning', at, `relevantCodeList is a placeholder (${list}).`);
            else if (['conceptscheme', 'collectie'].includes(prefixOf(list) ?? '') && !repo.isList(list)) report('error', at, `relevantCodeList ${list} does not exist in this repo.`);
        }
        if (r.variabele) {
            const selector = repo.byId.get(r.variabele);
            if (!selector) report('error', at, `variabele ${r.variabele} does not exist.`);
            else if (selector.record.inScheme !== r.inScheme) report('error', at, `variabele ${r.variabele} is not a field of the same step.`);
            else if (!selector.record.relevantCodeList) report('warning', at, `variabele ${r.variabele} has no relevantCodeList to select the stof.`);
        }
        for (const unit of splitValues(r.relevantUnit)) if (/TODO/i.test(unit)) report('warning', at, `relevantUnit is a placeholder (${unit}).`);
        if (r.relevantUnit && r.relevantDataType && !NUMERIC_DATATYPES.includes(r.relevantDataType)) report('warning', at, `unit on a non-numeric datatype (${r.relevantDataType}).`);
        for (const [column, value] of [['minValue', r.minValue], ['maxValue', r.maxValue]] as const) {
            if (!value) continue;
            if (!Number.isFinite(Number(value))) report('error', at, `${column} '${value}' is not a number.`);
            else if (!NUMERIC_DATATYPES.includes(r.relevantDataType)) report('warning', at, `${column} on a non-numeric datatype (${r.relevantDataType || '(none)'}).`);
        }
        if (r.minValue && r.maxValue && Number.isFinite(Number(r.minValue)) && Number.isFinite(Number(r.maxValue)) && Number(r.minValue) > Number(r.maxValue)) {
            report('warning', at, `minValue (${r.minValue}) is greater than maxValue (${r.maxValue}).`);
        }
        for (const [column, value] of Object.entries(r)) {
            for (const part of splitValues(value)) {
                const prefix = prefixOf(part);
                if (prefix && /^[a-zA-Z0-9_/.:-]+$/.test(part.slice(prefix.length + 1)) && !isDeclaredPrefix(prefix)) {
                    report('error', at, `${column}: prefix '${prefix}:' is not declared in config.yml.`);
                }
            }
        }
    }

    // _ui_after cycles and several _ui_first among siblings.
    const groups = new Map<string, Located[]>();
    for (const at of repo.rows.filter(r => isOperationalFile(r.file) && r.record._type === 'skos:Concept')) {
        const key = `${at.record.inScheme}|${at.record.broaderPartitive}`;
        groups.set(key, [...(groups.get(key) ?? []), at]);
    }
    for (const siblings of groups.values()) {
        try {
            uiOrder(siblings.map(sibling => sibling.record));
        } catch (error) {
            if (!(error instanceof ValidationError)) throw error;
            report('error', siblings[0], error.message);
        }
        const firsts = siblings.filter(s => s.record._ui_first === 'true');
        if (firsts.length > 1) report('warning', firsts[1], `several siblings have _ui_first (${firsts.map(f => f.record._id).join(', ')}).`);
        for (const start of siblings) {
            const seen = new Set<string>();
            let current: CsvRecord | undefined = start.record;
            while (current?._ui_after && !seen.has(current._id)) {
                seen.add(current._id);
                const afterId: string = current._ui_after;
                current = siblings.find(s => s.record._id === afterId)?.record;
            }
            if (current && seen.has(current._id) && current._id === start.record._id) report('error', start, '_ui_after forms a cycle.');
        }
    }

    const flows = listFlows();
    for (const entry of flows.reportingEntries) {
        if (!entry.valid) issues.push({
            level: 'error', location: 'poc/reporting-entries.json',
            message: `reporting entry ${entry.schemeId} must be a concept scheme in configured source ${entry.file}.`,
        });
    }
    for (const step of flows.stepsWithoutReportingEntry ?? []) {
        const at = repo.byId.get(step.id)!;
        issues.push({ level: 'warning', location: `src/source/${at.file}:${at.line}`, message: `step ${step.id} has no reporting entry in poc/reporting-entries.json.` });
    }
    for (const list of flows.unusedOptionLists) {
        const at = repo.byId.get(list.id)!;
        issues.push({ level: 'warning', location: `src/source/${at.file}:${at.line}`, message: `option list ${list.id} is not used as relevantCodeList anywhere.` });
    }
    for (const file of flows.filesNotInConfig ?? []) {
        issues.push({ level: 'error', location: `src/source/${file}`, message: 'not listed in source.codelijst_csv of config.yml, so it is not generated or published.' });
    }
    return {
        errors: issues.filter(i => i.level === 'error').length,
        warnings: issues.filter(i => i.level === 'warning').length,
        issues,
    };
}
