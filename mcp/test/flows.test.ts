import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, test } from 'vitest';
import { CsvFile } from '../src/csv.js';
import { loadReportingEntries, reportingEntriesPath } from '../../scripts/reporting-entries.mjs';
import { validatedWrite } from '../src/pipeline.js';

// Every test works on a fresh copy of src/source so the real code lists are never touched.
const realRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
let root: string;
let previous: string | undefined;
beforeEach(() => {
    previous = process.env.CODELIJST_ROOT;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codelijst-mcp-flows-'));
    fs.cpSync(path.join(realRoot, 'src', 'source'), path.join(root, 'src', 'source'), { recursive: true });
    fs.copyFileSync(path.join(realRoot, 'README.md'), path.join(root, 'README.md'));
    fs.mkdirSync(path.join(root, 'poc'), { recursive: true });
    fs.copyFileSync(path.join(realRoot, reportingEntriesPath), path.join(root, reportingEntriesPath));
    process.env.CODELIJST_ROOT = root;
});
afterEach(() => {
    if (previous === undefined) delete process.env.CODELIJST_ROOT;
    else process.env.CODELIJST_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
});

const { getFlow, getStep, listFlows, validateFlows, getOperationalConcept } = await import('../src/flows.js');
const { addField, addFlow, addFlowCollection, addFlowSelectionList, addStep, deleteField, deleteStep, mergeFlowFiles, reorderFields, updateFlowItem } = await import('../src/flows-edit.js');
// Number of validate_flows errors in the current sources; a new flow must not add any.
process.env.CODELIJST_ROOT = realRoot;
const validateFlowsBaseline = validateFlows().errors;
const read = (file: string) => fs.readFileSync(path.join(root, 'src', 'source', file), 'utf8');
const line = (file: string, id: string) => read(file).split('\n').find(l => l.startsWith(`${id},`));
const record = (file: string, id: string) => new CsvFile(path.join(root, 'src/source', file)).records.find(row => row._id === id)!;

function stageMergeSources(sources: string[]): void {
    const target = new CsvFile(path.join(root, 'src/source/operationeel_lucht.csv'));
    const rows = sources.map(source => {
        const schemeId = `conceptscheme:${source.replace(/\.csv$/, '')}`;
        const row = target.rows.find(item => item.record._id === schemeId);
        assert.ok(row, `${schemeId} must be present in the fixture target`);
        return { source, schemeId, row };
    });
    for (const { source, row } of rows) {
        fs.writeFileSync(
            path.join(root, 'src/source', source),
            `${target.lines[0]}\n${target.serialize(row.record)}\n${target.blankLine()}\n`,
        );
    }
    target.removeLines(rows.map(({ row }) => row.index));
    target.save();

    const configLines = read('config.yml').split('\n');
    const anchor = configLines.findIndex(value => /^\s*-\s+operationeel_lucht\.csv\s*$/.test(value));
    assert.ok(anchor >= 0, 'target file must be configured');
    const indent = /^(\s*)-/.exec(configLines[anchor])![1];
    configLines.splice(anchor + 1, 0, ...sources.map(source => `${indent}- ${source}`));
    fs.writeFileSync(path.join(root, 'src/source/config.yml'), configLines.join('\n'));

    const sourceByScheme = new Map(rows.map(({ source, schemeId }) => [schemeId, source]));
    const entries = loadReportingEntries(root).map(entry => ({
        ...entry,
        file: sourceByScheme.get(entry.schemeId) ?? entry.file,
    }));
    fs.writeFileSync(path.join(root, reportingEntriesPath), `${JSON.stringify(entries, null, 2)}\n`);
}

test('list_flows selects the declared reporting scheme', () => {
    const lucht = listFlows().reportingEntries.find(f => f.slug === 'lucht')!;
    assert.deepEqual(lucht.steps.map(s => s.id), ['conceptscheme:operationeel_lucht']);
});

test('get_step describes the form in display order, with conditions and options', () => {
    const step = getStep({ step: 'operationeel_grondstoffen' });
    assert.deepEqual(step.fields.map(f => f.id), ['grondstoffen:geproduceerd', 'grondstoffen:grondstof', 'grondstoffen:inkomend']);
    const grondstof = step.fields[1];
    assert.equal(grondstof.control, 'group');
    assert.equal(grondstof.repeatable, true);
    assert.deepEqual(grondstof.visibleWhen, { field: 'grondstoffen:geproduceerd', fieldLabel: 'Heeft u grondstoffen geproduceerd?', equals: 'true', equalsLabel: undefined });
    const resultaat = grondstof.parts!.find(field => field.id === 'grondstoffen:grondstof_resultaat')!;
    assert.equal(resultaat.id, 'grondstoffen:grondstof_resultaat');
    assert.deepEqual(resultaat.parts!.slice(0, 3).map(p => p.id), ['grondstoffen:grondstof_materiaalcode', 'grondstoffen:grondstof_omschrijving', 'grondstoffen:grondstof_hoeveelheid']);
    const variant = grondstof.parts!.find(p => p.id === 'grondstoffen:bestemming')!.parts!
        .find(p => p.id === 'grondstoffen:bestemmingsidentificatie-be')!;
    assert.equal(variant.variantOf?.length, 3);
    assert.equal(variant.visibleWhen?.equals, 'bestemming:belgisch');

    const peilmeting = getStep({ step: 'operationeel_grondwater' }).fields.find(f => f.id === 'grondwater:peilmeting')!;
    const peilmethode = peilmeting.parts!.find(p => p.id === 'grondwater:peilmeting-peilmethode')!;
    assert.equal(peilmethode.control, 'select');
    assert.deepEqual(peilmethode.options?.items?.map(i => i.label), ['Peillint', 'Automatische sonde', 'Andere methode']);
    assert.equal(peilmeting.parts!.find(p => p.id === 'grondwater:peilmeting-feature')!.control, 'feature-picker');
});

test('get_flow gives a readable outline', () => {
    const { outline } = getFlow({ flow: 'Lucht' });
    assert.match(outline, /Stap 1: .*operationeel_lucht\)/);
    assert.match(outline, /- Emissiepunt \(feature-picker, verplicht, kies uit Emissiepunt lucht\)/);
    assert.doesNotMatch(outline, /→ stap/);
    assert.match(outline, /Verbruik \(number, verplicht, eenheid csor_eenheid:E_89\)/);
});

test('add_flow previews and creates a reporting entry, file, config and prefix', () => {
    const manifestBefore = fs.readFileSync(path.join(root, reportingEntriesPath), 'utf8');
    const preview = addFlow({ code: 'afval', prefLabel: 'Afval', definition: 'Rapportering over afval.' });
    assert.ok(preview.changes!.some(change => change.file === reportingEntriesPath && change.after?.includes('"slug":"afval"')));
    assert.equal(fs.readFileSync(path.join(root, reportingEntriesPath), 'utf8'), manifestBefore);
    assert.ok(!fs.existsSync(path.join(root, 'src/source/operationeel_afval.csv')));
    addFlow({ code: 'afval', prefLabel: 'Afval', definition: 'Rapportering over afval.', dryRun: false });
    assert.deepEqual(loadReportingEntries(root).at(-1), {
        file: 'operationeel_afval.csv', schemeId: 'conceptscheme:operationeel_afval', slug: 'afval', label: 'Afval',
    });
    assert.match(read('operationeel_afval.csv'), /^_id,_type,.*\nconceptscheme:operationeel_afval,skos:ConceptScheme,/);
    assert.match(read('operationeel_afval.csv'), /,variabele,minValue,maxValue,isVerplicht,/);
    assert.match(read('config.yml'), /- operationeel_afval\.csv/);
    assert.match(read('config.yml'), /\n {2}afval: https:\/\/data\.omgeving\.vlaanderen\.be\/id\/concept\/riepr\/operationeel-afval\//);

    addField({ step: 'operationeel_afval', code: 'geproduceerd', prefLabel: 'Afval geproduceerd?', datatype: 'xsd:boolean', dryRun: false });
    addField({ step: 'operationeel_afval', code: 'stof', prefLabel: 'Afvalstof', isMeervoudig: true, conditionPath: 'afval:geproduceerd', conditionValue: 'true', dryRun: false });
    // The first field of an empty step is marked _ui_first; the next one follows it.
    assert.match(line('operationeel_afval.csv', 'afval:geproduceerd')!, /,,true,$/);
    assert.match(line('operationeel_afval.csv', 'afval:stof')!, /,afval:geproduceerd,,$/);
    assert.equal(record('operationeel_afval.csv', 'conceptscheme:operationeel_afval').definition, 'Rapportering over afval.');
    const flow = listFlows().reportingEntries.find(f => f.slug === 'afval')!;
    assert.deepEqual(flow.steps.map(s => s.id), ['conceptscheme:operationeel_afval']);
    assert.throws(() => addFlow({ code: 'status', prefLabel: 'Status' }), /context\.json/);
    assert.throws(() => addFlow({ code: 'test-afval', prefLabel: 'Afval' }), /already exists/);
    for (const code of ['test-', 'test--flow']) {
        assert.throws(() => addFlow({ code, prefLabel: 'Testflow' }), /single internal hyphens/);
    }
    assert.equal(validateFlows().errors, validateFlowsBaseline);
});

test('merge_flow_files previews and consolidates source files without merging reporting entries', () => {
    const sources = ['operationeel_lucht_productie.csv', 'operationeel_lucht_drempelverklaring.csv'];
    stageMergeSources(sources);
    const preview = mergeFlowFiles({ target: 'operationeel_lucht.csv', sources });
    assert.match(preview.status, /dry-run/);
    assert.ok(preview.insertedLines!.some(value => value.startsWith('conceptscheme:operationeel_lucht_productie,')));
    assert.ok(preview.changes!.some(change => change.file === 'src/source/config.yml' && change.removed?.[0].includes(sources[0])));
    assert.ok(preview.changes!.some(change => change.file === reportingEntriesPath && change.after?.includes('"file":"operationeel_lucht.csv"')));
    assert.ok(sources.every(source => fs.existsSync(path.join(root, 'src/source', source))));

    mergeFlowFiles({ target: 'operationeel_lucht.csv', sources, dryRun: false });
    assert.ok(sources.every(source => !fs.existsSync(path.join(root, 'src/source', source))));
    assert.ok(!sources.some(source => read('config.yml').includes(`- ${source}`)));
    const entries = loadReportingEntries(root).filter(entry => ['lucht-productie', 'lucht-drempelverklaring'].includes(entry.slug));
    assert.equal(entries.length, 2);
    assert.ok(entries.every(entry => entry.file === 'operationeel_lucht.csv'));
    assert.ok(record('operationeel_lucht.csv', 'conceptscheme:operationeel_lucht_productie'));
    assert.ok(record('operationeel_lucht.csv', 'conceptscheme:operationeel_lucht_drempelverklaring'));
    assert.equal(validateFlows().errors, validateFlowsBaseline);
});

test('failed merge validation restores source files, config and reporting entries', async () => {
    const sources = ['operationeel_lucht_productie.csv'];
    stageMergeSources(sources);
    const originals = new Map(sources.map(source => [source, read(source)]));
    const config = read('config.yml');
    const manifest = fs.readFileSync(path.join(root, reportingEntriesPath), 'utf8');
    await assert.rejects(validatedWrite(() => mergeFlowFiles({
        target: 'operationeel_lucht.csv', sources, dryRun: false,
    }), {
        root,
        csvFix: async () => ({ ok: true, exitCode: 0, durationMs: 0, output: '', summary: '', fixedLines: [] }),
        generate: async () => ({ ok: false, exitCode: 1, durationMs: 0, output: 'test failure', summary: 'test failure' }),
    }), /rolled back/);
    for (const [source, content] of originals) assert.equal(read(source), content);
    assert.equal(read('config.yml'), config);
    assert.equal(fs.readFileSync(path.join(root, reportingEntriesPath), 'utf8'), manifest);
});

test('failed flow validation restores reporting entries, source and prefix files', async () => {
    for (const missing of [false, true]) {
        const manifest = path.join(root, reportingEntriesPath);
        const original = fs.readFileSync(manifest, 'utf8');
        if (missing) fs.unlinkSync(manifest);
        const config = read('config.yml');
        const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
        await assert.rejects(validatedWrite(() => addFlow({
            code: 'test-flow', prefLabel: 'Testflow', dryRun: false,
        }), {
            root,
            csvFix: async () => ({ ok: true, exitCode: 0, durationMs: 0, output: '', summary: '', fixedLines: [] }),
            generate: async () => ({ ok: false, exitCode: 1, durationMs: 0, output: 'test failure', summary: 'test failure' }),
        }), /rolled back/);
        assert.ok(!fs.existsSync(path.join(root, 'src/source/operationeel_test_flow.csv')));
        assert.equal(read('config.yml'), config);
        assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), readme);
        if (missing) {
            assert.ok(!fs.existsSync(manifest));
            fs.writeFileSync(manifest, original);
        } else assert.equal(fs.readFileSync(manifest, 'utf8'), original);
    }
});

test('add_field appends after the last ordered sibling and checks references', () => {
    addField({ step: 'lucht', code: 'brandstof_dichtheid', parent: 'lucht:brandstof', prefLabel: 'Dichtheid', datatype: 'xsd:decimal', relation: 'qudt:numericValue', dryRun: false });
    assert.match(line('operationeel_lucht.csv', 'lucht:brandstof_dichtheid')!, /,lucht:brandstof_verbruik,$/);
    const parts = getStep({ step: 'lucht' }).fields.find(field => field.id === 'lucht:brandstof')!.parts!.map(p => p.id);
    assert.equal(parts.at(-1), 'lucht:brandstof_dichtheid');

    const base = { step: 'operationeel_grondwater', prefLabel: 'X' };
    assert.throws(() => addField({ ...base, code: 'x1', parent: 'lucht:brandstof' }), /not a field of/);
    assert.throws(() => addField({ ...base, code: 'x2', conditionPath: 'grondwater:peilmeting-pomptoestand', conditionValue: 'pomptoestand:kapot' }), /not an option/);
    assert.throws(() => addField({ ...base, code: 'x4', uiAfter: 'lucht:brandstof' }), /not a sibling/);
    assert.throws(() => addField({ ...base, code: 'x5', datatype: 'xsd:string', unit: ['csor_eenheid:E_59'] }), /numeric/);
});

test('validation notes can be previewed, saved, read and cleared on operational fields', () => {
    const id = 'grondwater:onttrekking-hoeveelheid';
    const message = 'Vul een positief volume in.';
    const before = read('operationeel_grondwater.csv');
    const preview = updateFlowItem({ id, set: { note: message } });
    assert.match(JSON.stringify(preview), /Vul een positief volume in/);
    assert.equal(read('operationeel_grondwater.csv'), before);
    updateFlowItem({ id, set: { note: message }, dryRun: false });
    assert.match(read('operationeel_grondwater.csv').split('\n')[0], /,definition,note,/);
    assert.match(line('operationeel_grondwater.csv', id)!, /Vul een positief volume in/);
    assert.equal(getOperationalConcept({ concept: id }).ui?.note, message);
    updateFlowItem({ id, set: { note: null }, dryRun: false });
    assert.doesNotMatch(line('operationeel_grondwater.csv', id)!, /Vul een positief volume in/);
});

test('related variants are kept symmetric', () => {
    addField({
        step: 'operationeel_grondstoffen', code: 'bestemmingsidentificatie-eu', parent: 'grondstoffen:grondstof', prefLabel: 'Bestemmingsidentificatie',
        conditionPath: 'grondstoffen:grondstof_bestemming_type', conditionValue: 'bestemming:buitenlands',
        related: ['grondstoffen:bestemmingsidentificatie-be'], dryRun: false,
    });
    assert.match(line('operationeel_grondstoffen.csv', 'grondstoffen:bestemmingsidentificatie-be')!, /grondstoffen:bestemmingsidentificatie-eu$/);
    deleteField({ field: 'grondstoffen:bestemmingsidentificatie-eu', dryRun: false });
    assert.doesNotMatch(read('operationeel_grondstoffen.csv'), /bestemmingsidentificatie-eu/);
});

test('delete_field keeps the ordering of the remaining siblings and refuses used triggers', () => {
    deleteField({ field: 'lucht:brandstof_s', dryRun: false });
    assert.equal(record('operationeel_lucht.csv', 'lucht:brandstof_as')._ui_after, 'lucht:brandstof_aard');
    deleteField({ field: 'grondwater:onttrekking', dryRun: false });
    assert.equal(line('operationeel_grondwater.csv', 'grondwater:onttrekking-hoeveelheid'), undefined);
    assert.equal(record('operationeel_grondwater.csv', 'grondwater:peilmeting')._ui_first, 'true');
    assert.throws(() => deleteField({ field: 'grondstoffen:geproduceerd' }), /conditionPath/);
});

test('reorder_fields rewrites _ui_first/_ui_after', () => {
    reorderFields({ step: 'operationeel_grondwater', order: ['grondwater:kwaliteitsmeting', 'grondwater:onttrekking', 'grondwater:peilmeting'], dryRun: false });
    assert.deepEqual(getStep({ step: 'operationeel_grondwater' }).fields.map(f => f.id), ['grondwater:kwaliteitsmeting', 'grondwater:onttrekking', 'grondwater:peilmeting']);
    assert.throws(() => reorderFields({ step: 'operationeel_grondwater', order: ['grondwater:peilmeting'] }), /exactly once/);
});

test('steps: explicit file, protected references and reporting entries', () => {
    const before = read('operationeel_water.csv');
    addStep({ name: 'operationeel_water_extra', prefLabel: 'Extra', file: 'operationeel_water.csv' });
    assert.equal(read('operationeel_water.csv'), before);
    addStep({ name: 'operationeel_water_extra', prefLabel: 'Extra', file: 'operationeel_water.csv', dryRun: false });
    addField({ step: 'water_extra', code: 'test_option', prefLabel: 'Testoptie', datatype: 'xsd:string', dryRun: false });
    addField({ step: 'water', code: 'test_reference', prefLabel: 'Testkeuze', codeList: ['conceptscheme:operationeel_water_extra'], dryRun: false });
    assert.throws(() => deleteStep({ step: 'operationeel_water_extra' }), /relevantCodeList/);
    deleteField({ field: 'water:test_reference', dryRun: false });
    deleteStep({ step: 'operationeel_water_extra', dryRun: false });
    assert.doesNotMatch(read('operationeel_water.csv'), /operationeel_water_extra/);
    assert.doesNotMatch(read('operationeel_water.csv'), /water:test_option/);
    assert.throws(() => deleteStep({ step: 'water' }), /declared reporting entry/);
});

test('update_flow_item edits fields and steps within their allowed properties', () => {
    updateFlowItem({ id: 'grondwater:peilmeting-pomptoestand', set: { isVerplicht: true }, dryRun: false });
    assert.equal(getOperationalConcept({ concept: 'grondwater:peilmeting-pomptoestand' }).ui?.required, true);
    updateFlowItem({ id: 'conceptscheme:operationeel_lucht', set: { prefLabel: 'Luchtrapportering' }, dryRun: false });
    assert.match(getFlow({ flow: 'lucht' }).outline, /Stap 1: Luchtrapportering/);
    assert.throws(() => updateFlowItem({ id: 'conceptscheme:operationeel_lucht', set: { datatype: 'xsd:string' } }), /only prefLabel, definition/);
    assert.throws(() => updateFlowItem({ id: 'lucht:brandstof_naam', set: { code: 'x' } as never }), /published URI/);
});

test('minValue and maxValue: numeric bounds on a field, cleared with null', () => {
    addField({
        step: 'lucht', code: 'brandstof_dichtheid_range', parent: 'lucht:brandstof', prefLabel: 'Dichtheid range',
        datatype: 'xsd:decimal', minValue: 0.5, maxValue: 1.2, dryRun: false,
    });
    const header = read('operationeel_lucht.csv').split('\n')[0].split(',');
    assert.equal(header[header.indexOf('variabele') + 1], 'minValue');
    assert.equal(header[header.indexOf('minValue') + 1], 'maxValue');
    const cells = line('operationeel_lucht.csv', 'lucht:brandstof_dichtheid_range')!.split(',');
    assert.equal(cells[header.indexOf('minValue')], '0.5');
    assert.equal(cells[header.indexOf('maxValue')], '1.2');
    const field = getStep({ step: 'lucht' }).fields.find(field => field.id === 'lucht:brandstof')!.parts!.find(p => p.id === 'lucht:brandstof_dichtheid_range')!;
    assert.deepEqual(field.range, { min: 0.5, max: 1.2 });
    assert.match(getFlow({ flow: 'lucht' }).outline, /Dichtheid range \(number, bereik vanaf 0\.5 tot 1\.2\)/);

    updateFlowItem({ id: 'lucht:brandstof_dichtheid_range', set: { maxValue: null }, dryRun: false });
    const after = line('operationeel_lucht.csv', 'lucht:brandstof_dichtheid_range')!.split(',');
    assert.equal(after[header.indexOf('minValue')], '0.5');
    assert.equal(after[header.indexOf('maxValue')], '');
    assert.deepEqual(getStep({ step: 'lucht' }).fields.find(field => field.id === 'lucht:brandstof')!.parts!.find(p => p.id === 'lucht:brandstof_dichtheid_range')!.range, { min: 0.5 });

    assert.throws(() => updateFlowItem({ id: 'lucht:brandstof_dichtheid_range', set: { minValue: 2, maxValue: 1 } }), /greater than maxValue/);
    assert.throws(() => addField({ step: 'lucht_rapportering', code: 'x_range', prefLabel: 'X', datatype: 'xsd:string', minValue: 1 }), /only applies to numeric/);
    assert.throws(() => updateFlowItem({ id: 'lucht:brandstof_naam', set: { minValue: 1 } }), /only applies to numeric/);
});

test('add_flow_collection and variabele: a value field points to the field where its stof is selected', () => {
    addFlowCollection({ name: 'test_stoffen', prefLabel: 'Teststoffen', members: ['csor_variabele:V_424', 'csor_variabele:V_46'], dryRun: false });
    assert.match(read('operationeel_misc.csv'), /\ncollectie:test_stoffen,skos:Collection,/);
    assert.match(read('operationeel_misc.csv'), /\ncsor_variabele:V_46,[^\n]*collectie:test_stoffen/);
    assert.throws(() => addFlowCollection({ name: 'test_stoffen', members: ['csor_variabele:V_46'], extend: true }), /already a member/);
    addFlowCollection({ name: 'test_stoffen', members: ['csor_variabele:V_231'], extend: true, dryRun: false });

    assert.throws(() => updateFlowItem({ id: 'water:lozing-jaarvracht', set: { variabele: 'water:lozing-debiet' } }), /has no relevantCodeList/);
    assert.throws(() => updateFlowItem({ id: 'water:lozing-jaarvracht', set: { variabele: 'grondwater:volume' } }), /not a field of/);
    updateFlowItem({ id: 'water:lozing-stof', set: { codeList: ['collectie:test_stoffen'], relevantRiepr: null }, dryRun: false });
    updateFlowItem({ id: 'water:lozing-jaarvracht', set: { variabele: null }, dryRun: false });
    updateFlowItem({ id: 'water:lozing-jaarvracht', set: { variabele: 'water:lozing-stof', drager: 'csor_drager:DR_1' }, dryRun: false });
    const header = read('operationeel_water.csv').split('\n')[0].split(',');
    assert.equal(header[header.indexOf('soortWaartbepaling') + 1], 'variabele');
    const rows = read('operationeel_water.csv').split('\n');
    // Every row keeps its cells under the right column after the column is inserted.
    const jaarvracht = rows.find(l => l.startsWith('water:lozing-jaarvracht,'))!.split(',');
    assert.equal(jaarvracht[header.indexOf('variabele')], 'water:lozing-stof');
    assert.equal(jaarvracht[header.indexOf('_ui_after')], 'water:lozing-concentratie');
    assert.equal(getOperationalConcept({ concept: 'water:lozing-jaarvracht' }).ui?.semantics?.variabele, 'water:lozing-stof');
    assert.deepEqual(getOperationalConcept({ concept: 'water:lozing-stof' }).ui?.options?.items?.map(i => i.id), ['csor_variabele:V_424', 'csor_variabele:V_46', 'csor_variabele:V_231']);
});

test('add_flow_selection_list previews and creates local options with a declared prefix', () => {
    const miscBefore = read('operationeel_misc.csv');
    const configBefore = read('config.yml');
    const readmeBefore = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
    const params = {
        name: 'voorbeeldlijst',
        prefix: 'voorbeeldoptie',
        prefLabel: 'Voorbeeldlijst',
        definition: 'Een illustratieve selectielijst met niet-limitatieve voorbeeldwaarden.',
        concepts: [{
            code: 'eerste_waarde',
            prefLabel: 'Eerste waarde',
            definition: 'Een voorbeeldwaarde voor deze selectielijst.',
        }],
    };

    const preview = addFlowSelectionList(params);
    assert.match(preview.status, /dry-run/);
    assert.equal(read('operationeel_misc.csv'), miscBefore);
    assert.equal(read('config.yml'), configBefore);
    assert.equal(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), readmeBefore);
    assert.ok(preview.insertedLines?.some(line => line.startsWith('conceptscheme:operationeel_voorbeeldlijst,skos:ConceptScheme')));
    assert.ok(preview.insertedLines?.some(line => line.startsWith('voorbeeldoptie:eerste_waarde,skos:Concept')));

    addFlowSelectionList({ ...params, dryRun: false });
    assert.ok(line('operationeel_misc.csv', 'conceptscheme:operationeel_voorbeeldlijst'));
    assert.ok(line('operationeel_misc.csv', 'voorbeeldoptie:eerste_waarde'));
    assert.match(read('config.yml'), /voorbeeldoptie: https:\/\/data\.omgeving\.vlaanderen\.be\/id\/concept\/riepr\/operationeel-voorbeeldoptie\//);
    assert.match(fs.readFileSync(path.join(root, 'README.md'), 'utf8'), /\| `voorbeeldoptie:` \| `operationeel-voorbeeldoptie\/` \|/);
    assert.throws(() => addFlowSelectionList(params), /already exists/);
    assert.throws(() => addFlowSelectionList({ ...params, name: 'bad_name', prefix: 'skos' }), /already declared/);
});

test('add_flow_selection_list extends an existing local list without changing other rows', () => {
    const before = read('operationeel_misc.csv');
    const params = {
        name: 'energievormen',
        prefix: 'energievorm',
        extend: true,
        concepts: [{ code: 'test_optie', prefLabel: 'Testoptie', definition: 'Een andere energievorm.' }],
    };
    const preview = addFlowSelectionList(params);
    assert.equal(read('operationeel_misc.csv'), before);
    assert.ok(preview.insertedLines?.some(value => value.startsWith('energievorm:test_optie,skos:Concept,')));
    addFlowSelectionList({ ...params, dryRun: false });
    assert.equal(read('operationeel_misc.csv').replace(preview.insertedLines![0] + '\n', ''), before);
    assert.throws(() => addFlowSelectionList(params), /already exists/);
    assert.throws(() => addFlowSelectionList({ ...params, prefix: 'brandstoftype' }), /different prefix/);
    assert.throws(() => addFlowSelectionList({ ...params, name: 'niet_bestaand' }), /existing concept scheme/);
});
