#!/usr/bin/env node
// MCP server for querying and managing the systeemtype and eigenschappen code
// lists of codelijst-rie-iepr (src/source/<systeem>types.csv and <systeem>eigenschappen.csv).

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { addField, addFlow, addFlowCollection, addFlowSelectionList, addStep, deleteField, deleteStep, mergeFlowFiles, moveField, reorderFields, updateFlowItem } from './flows-edit.js';
import { getFlow, getOperationalConcept, getStep, listFlows, OPERATIONAL_DATATYPES, validateFlows } from './flows.js';
import { addProperty, configurePropertyColumns, deleteProperty, listProperties, updateProperty, type CodeListSource } from './eigenschappen.js';
import {
    addSelectionList, deleteSelectionList, findCodeLists, removeListEntries, updateSelectionList,
} from './lists.js';
import { runCsvFix, runGenerateSkos, validatedWrite } from './pipeline.js';
import { getProperty, getTypeProperties, searchCodelists } from './query.js';
import { SYSTEMS } from './repo.js';
import { DATATYPES, KNOWN_RELATIONS, ValidationError } from './rules.js';
import { getReportingPreview } from './reporting.js';
import { applyOperationalBatch } from './flows-batch.js';
import { addType, configureTypeAdaptability, deleteType, listTypes, updateType } from './systeemtypes.js';
import { validate } from './validate.js';

const server = new McpServer(
    { name: 'codelijst-rie-iepr', version: '0.2.1' },
    {
        instructions:
            'Answers questions about and manages the systeemtypes (<systeem>types.csv) and eigenschappen (<systeem>eigenschappen.csv) ' +
            `code lists for the systems ${SYSTEMS.join(', ')}, including the inline selection lists they use, and the ` +
            'operationele flows (operationeel_*.csv: reporting groups, steps, fields and the form they produce). ' +
            'Always look at the existing entries first, run every write tool with dryRun=true, show the preview to the user, ' +
            'and only then write with dryRun=false. Every real write runs npm run csv:fix, is validated with `npm run generate_skos` and rolled back when it fails. ' +
            'Inline concept schemes in eigenschappen use the id conceptscheme:<object>_<list> where object is the system or a type, e.g. conceptscheme:lozingspunt_lozingsplaats. Collections use collectie:<name>. ' +
            'Identifiers are published URIs and cannot be renamed; deleted concepts are published as withdrawn. ' +
            'All labels and definitions are in Dutch.',
    },
);

// ---------------------------------------------------------------------------
// Shared schemas and helpers
// ---------------------------------------------------------------------------

const system = z.enum(SYSTEMS).describe('The system (systeem) whose code list to use.');
const dryRun = z.boolean().default(true).describe(
    'Preview the change without writing. Defaults to true; set false only after the user confirmed the preview. ' +
    'A real write is validated with `npm run generate_skos` and rolled back if that fails.',
);
const code = z.string().describe('Local part of the identifier in lowercase snake_case, without prefix (e.g. "directe_stookinstallatie").');
const prefLabel = z.string().describe('Dutch label starting with a capital letter (e.g. "Directe stookinstallatie").');
const definition = z.string().describe('Dutch definition: one full sentence ending with a period.');
const datatype = z.enum(DATATYPES).describe('relevantDataType for a free-input value.');
const relation = z.string().describe(`How the value relates to the property, default rdfs:value. Usual: ${KNOWN_RELATIONS.join(', ')}.`);
const relevantProperty = z.string().describe('External property this corresponds to, e.g. dbo:height, dbo:depth, dbo:diameter.');
const appliesTo = z.array(z.string()).describe('relevantRiepr: types from <systeem>types.csv (code or CURIE) this property applies to, or ["all"] for every type.');
const unit = z.array(z.string()).describe('relevantUnit for numeric datatypes: a CSOR unit like csor_eenheid:E_59 (m), or a collectie of units to choose from.');
const codeList = z.array(z.string()).describe('relevantCodeList: concept scheme(s) or collection(s) to select from.');
const codeListSource = z.enum(['published', 'inline']).describe('Whether codeList is an already published list or one defined inline in the eigenschappen CSV. Ask the user when unsure.');
const readOnly = { readOnlyHint: true };
const destructive = { destructiveHint: true };

function json(value: unknown): CallToolResult {
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
}

function respond<A>(fn: (args: A) => unknown): (args: A) => Promise<CallToolResult> {
    return async args => {
        try {
            return json(await fn(args));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const prefix = error instanceof ValidationError ? 'Validation failed, nothing was written:\n' : 'Error: ';
            return { isError: true, content: [{ type: 'text', text: prefix + message }] };
        }
    };
}

/** Real writes are validated with the generator and rolled back on failure. */
function write<A extends { dryRun?: boolean }, R>(fn: (args: A) => R | Promise<R>): (args: A) => Promise<unknown> {
    return async args => (args.dryRun === false ? validatedWrite(() => fn(args)) : fn(args));
}

/**
 * Uses MCP elicitation, when the client supports it, to let the user decide
 * whether a code list is already published or should be created inline.
 */
async function askCodeListSource(lists: string[]): Promise<CodeListSource | undefined> {
    if (!server.server.getClientCapabilities()?.elicitation) return undefined;
    const answer = await server.server.elicitInput({
        message: `Is ${lists.join(', ')} an already published code list, or should it be created in the eigenschappen CSV?`,
        requestedSchema: {
            type: 'object',
            properties: {
                codeListSource: {
                    type: 'string',
                    title: 'Code list source',
                    enum: ['published', 'inline'],
                    enumNames: ['Already published (reference it)', 'New list in the eigenschappen CSV'],
                },
            },
            required: ['codeListSource'],
        },
    });
    const value = answer.action === 'accept' ? answer.content?.codeListSource : undefined;
    return value === 'published' || value === 'inline' ? value : undefined;
}

// ---------------------------------------------------------------------------
// Questions
// ---------------------------------------------------------------------------

server.registerTool('list_types', {
    title: 'List systeemtypes',
    description:
        'List the types in <systeem>types.csv with their labels, definitions and broader type, e.g. to answer "Welke typen ' +
        'installaties bestaan er?" (subtypes have a broader; isOnzichtbaar types are structural and not offered to users). ' +
        'Also call this before adding, editing or deleting a type.',
    inputSchema: { system },
    annotations: readOnly,
}, respond(({ system }) => listTypes(system)));

server.registerTool('list_properties', {
    title: 'List eigenschappen',
    description:
        'List the eigenschappen in <systeem>eigenschappen.csv: top-level properties, composite properties with their parts, ' +
        'the types each applies to (relevantRiepr), datatypes, units, code lists, and the inline concept schemes/collections ' +
        'defined in the same file. Use these as examples before adding a property, and to find what to edit or delete.',
    inputSchema: { system },
    annotations: readOnly,
}, respond(({ system }) => listProperties(system)));

server.registerTool('get_type_properties', {
    title: 'Eigenschappen van een type',
    description:
        'Answer "Wat zijn de eigenschappen van een <type>?": resolves a type by label, code or CURIE (e.g. "fakkel", ' +
        '"directe stookinstallatie", "installatie:fakkel") across all systems and returns every eigenschap that applies to it, ' +
        'directly, inherited from a broader type, or because it applies to all types of the system, including composite ' +
        'parts, datatypes, units and the options of selection lists. Properties that only apply to its subtypes are listed separately.',
    inputSchema: {
        type: z.string().describe('Type label, code or CURIE as the user wrote it, e.g. "fakkel".'),
        system: system.optional().describe('Restrict the lookup to one system when the name is ambiguous.'),
    },
    annotations: readOnly,
}, respond(args => getTypeProperties(args)));

server.registerTool('get_property', {
    title: 'Details van een eigenschap',
    description:
        'Answer questions about one eigenschap, e.g. "Welke installaties hebben een geïnstalleerd vermogen?" or "Welke ' +
        'lozingsplaatsen kan ik kiezen?": resolves it by label, code or CURIE and returns its definition, datatype, unit, ' +
        'selection options, parts, and all types it applies to (including subtypes).',
    inputSchema: {
        property: z.string().describe('Property label, code or CURIE, e.g. "lozingsplaats".'),
        system: system.optional(),
    },
    annotations: readOnly,
}, respond(args => getProperty(args)));

server.registerTool('search_codelists', {
    title: 'Zoeken in types en eigenschappen',
    description:
        'Free-text search (case- and accent-insensitive) over types, eigenschappen and selection options of all six systems, ' +
        'and over the operationele themas, steps and fields (kind=operational; not combined with system). ' +
        'Use it when a name does not resolve directly or to find where a term is used.',
    inputSchema: {
        query: z.string(),
        system: system.optional(),
        kind: z.enum(['all', 'type', 'property', 'option', 'operational']).default('all'),
    },
    annotations: readOnly,
}, respond(args => searchCodelists(args)));

server.registerTool('find_code_lists', {
    title: 'Find code lists',
    description:
        'Find concept schemes and collections that a property could use as codeList: those defined in this repo, those ' +
        'referenced from outside it, and optionally (searchPublished=true) those published on data.omgeving.vlaanderen.be.',
    inputSchema: {
        query: z.string().optional().describe('Case-insensitive text to match ids and labels.'),
        searchPublished: z.boolean().default(false).describe('Also search the public SPARQL endpoint (needs network).'),
    },
    annotations: { ...readOnly, openWorldHint: true },
}, respond(args => findCodeLists(args)));

server.registerTool('validate_codelists', {
    title: 'Validate type and eigenschappen CSVs',
    description:
        'Quick check of the type and eigenschappen CSVs: column counts, duplicate ids, unresolved references (broader, ' +
        'broaderPartitive, relevantRiepr, collections), undeclared prefixes and missing datatypes/definitions.',
    inputSchema: { system: system.optional().describe('Limit to one system; omit for all.') },
    annotations: readOnly,
}, respond(({ system }) => validate(system ? [system] : SYSTEMS)));

server.registerTool('generate_skos', {
    title: 'Run npm run generate_skos',
    description:
        'Run the full generator (`npm run generate_skos` in the repo root): checks prefixes and relevantRiepr references, ' +
        'regenerates all output formats and runs SHACL validation. The write tools already run it after every change; ' +
        'use this to check the current state, e.g. after a manual edit.',
    inputSchema: {},
}, respond(async () => {
    const csvResult = await runCsvFix();
    if (!csvResult.ok) throw new Error(`npm run csv:fix failed (exit ${csvResult.exitCode}).\n\n${csvResult.summary}`);
    const { ok, exitCode, durationMs, summary } = await runGenerateSkos();
    if (!ok) throw new Error(`npm run generate_skos failed (exit ${exitCode}).\n\n${summary}`);
    return { csvFix: { ok: true, durationMs: csvResult.durationMs, summary: csvResult.summary, fixedLines: csvResult.fixedLines }, ok, durationMs, summary };
}));

// ---------------------------------------------------------------------------
// Systeemtypes
// ---------------------------------------------------------------------------

server.registerTool('add_type', {
    title: 'Add a systeemtype',
    description:
        'Add a type (skos:Concept) to <systeem>types.csv. The id becomes <systeem>:<code>; a top-level type gets ' +
        'topConceptOf=conceptscheme:<systeem>types, a subtype gets broader=<parent> instead. isMeetbaar defaults to true ' +
        '(every systeemtype so far is meetbaar); set isOnzichtbaar for structural types users should not pick, or for hierarchical grouping parents like schoorsteen.',
    inputSchema: {
        system,
        code,
        prefLabel,
        definition,
        broader: z.string().optional().describe('Existing type this is a subtype of (code or CURIE, e.g. "stookinstallatie").'),
        altLabel: z.string().optional(),
        scopeNote: z.string().optional(),
        isOnzichtbaar: z.boolean().default(false),
        isMeetbaar: z.boolean().default(true),
        isAanpasbaar: z.boolean().default(false).describe('Whether the type can be changed to another adaptable sibling.'),
        dryRun,
    },
}, respond(write(args => addType(args))));

server.registerTool('update_type', {
    title: 'Edit a systeemtype',
    description:
        'Change fields of an existing type in <systeem>types.csv. Only the fields in `set` change; null clears a field. ' +
        'Setting or clearing broader moves it below another type or makes it a top-level type. The code (and so the URI) ' +
        'cannot change: to rename, add a new type and delete the old one.',
    inputSchema: {
        system,
        type: z.string().describe('The type to edit (code or CURIE).'),
        set: z.object({
            prefLabel: prefLabel.optional(),
            definition: definition.optional(),
            altLabel: z.string().nullable().optional(),
            scopeNote: z.string().nullable().optional(),
            broader: z.string().nullable().optional().describe('New broader type, or null to make it a top-level type.'),
            isOnzichtbaar: z.boolean().optional(),
            isMeetbaar: z.boolean().optional(),
            isAanpasbaar: z.boolean().optional(),
        }),
        dryRun,
    },
}, respond(write(args => updateType(args))));

server.registerTool('configure_type_adaptability', {
    title: 'Configure system type adaptability',
    description: 'Add isAanpasbaar to each system type CSV if missing, and mark the specified type CURIEs as adaptable. Existing values are preserved.',
    inputSchema: {
        types: z.array(z.string()).describe('Type CURIEs to mark as adaptable.'),
        dryRun,
    },
}, respond(write(args => configureTypeAdaptability(args))));

server.registerTool('delete_type', {
    title: 'Delete a systeemtype',
    description:
        'Remove a type from <systeem>types.csv; after publication it is marked withdrawn. Refused while the type has ' +
        'subtypes or is referenced elsewhere (e.g. operationele codelijsten). Eigenschappen that list it in relevantRiepr ' +
        'block the delete unless removeFromProperties=true, which removes it from them (an eigenschap that would apply to no ' +
        'type is never left behind). Confirm with the user before deleting.',
    inputSchema: {
        system,
        type: z.string().describe('The type to delete (code or CURIE).'),
        removeFromProperties: z.boolean().default(false).describe('Also remove the type from relevantRiepr of eigenschappen in the same system.'),
        dryRun,
    },
    annotations: destructive,
}, respond(write(args => deleteType(args))));

// ---------------------------------------------------------------------------
// Eigenschappen
// ---------------------------------------------------------------------------

server.registerTool('add_property', {
    title: 'Add an eigenschap',
    description:
        'Add a property (eigenschap) to <systeem>eigenschappen.csv. The id becomes <systeem>eigenschappen:<code>.\n' +
        '- Typering: a selection between kinds of the system itself ("Type emissiepunt", "Type stookinstallatie", or options ' +
        'that are existing or withdrawn types) is refused: those are subtypes, add them with add_type.\n' +
        '- Simple value: give datatype (and unit for numbers); relation defaults to rdfs:value.\n' +
        '- Selection: give codeList instead of datatype, plus codeListSource. If you do not know whether the list is ' +
        'already published, ASK THE USER: \'published\' references an existing list (see find_code_lists), \'inline\' ' +
        'means a new conceptscheme/collection in the same CSV that you create first with add_selection_list.\n' +
        '- Composite (several fields filled in together, e.g. naam + diepte): add the parent with composite=true ' +
        '(usually isMeervoudig=true), then each part with parent=<parent code> and code <parent>_<part>.\n' +
        'Top-level properties need appliesTo (relevantRiepr): the types they apply to, or "all". A composite may instead carry appliesTo on each of its parts (broaderPartitive points from part to composite).',
    inputSchema: {
        system,
        code,
        prefLabel,
        definition,
        appliesTo: appliesTo.default([]).describe(`${appliesTo.description} Required for top-level properties, optional for parts.`),
        parent: z.string().optional().describe('Composite property this is a part of (code or CURIE); sets broaderPartitive.'),
        composite: z.boolean().default(false).describe('True for a composite property that only groups parts.'),
        datatype: datatype.optional(),
        relation: relation.optional(),
        relevantProperty: relevantProperty.optional(),
        unit: unit.default([]),
        codeList: codeList.default([]),
        codeListSource: codeListSource.optional(),
        isVerplicht: z.boolean().default(false),
        isMeervoudig: z.boolean().default(false),
        isMultiselect: z.boolean().default(false).describe('Allow selecting several values from codeList.'),
        isOnzichtbaar: z.boolean().optional(),
        schemaAgency: z.string().optional(),
        sjabloon: z.string().optional().describe('Template with source property CURIEs in braces, e.g. {meetpunteigenschappen:merk}/{meetpunteigenschappen:serienummer}.'),
        minValue: z.number().optional().describe('Inclusive lower bound for a numeric property.'),
        maxValue: z.number().optional().describe('Inclusive upper bound for a numeric property.'),
        altLabel: z.string().optional(),
        scopeNote: z.string().optional(),
        dryRun,
    },
}, respond(write(args => addProperty(args, { askCodeListSource }))));

server.registerTool('update_property', {
    title: 'Edit an eigenschap',
    description:
        'Change fields of an existing eigenschap in <systeem>eigenschappen.csv. Only the fields in `set` change; null clears ' +
        'a field (e.g. datatype: null together with a new codeList to turn a value into a selection). A new codeList needs ' +
        'codeListSource (ask the user whether it is published or inline). Setting parent moves a part to another composite. ' +
        'The code (and so the URI) cannot change: to rename, add a new eigenschap and delete the old one.',
    inputSchema: {
        system,
        property: z.string().describe('The eigenschap to edit (code or CURIE).'),
        set: z.object({
            prefLabel: prefLabel.optional(),
            definition: definition.optional(),
            altLabel: z.string().nullable().optional(),
            scopeNote: z.string().nullable().optional(),
            appliesTo: appliesTo.optional().describe(`${appliesTo.description} Replaces the current list.`),
            parent: z.string().optional().describe('Move this part to another composite.'),
            datatype: datatype.nullable().optional(),
            relation: relation.nullable().optional(),
            relevantProperty: relevantProperty.nullable().optional(),
            unit: unit.nullable().optional().describe(`${unit.description} Replaces the current units; null clears them.`),
            codeList: codeList.nullable().optional().describe(`${codeList.description} Replaces the current lists; null clears them.`),
            codeListSource: codeListSource.optional(),
            isVerplicht: z.boolean().optional(),
            isMeervoudig: z.boolean().optional(),
            isMultiselect: z.boolean().optional(),
            isOnzichtbaar: z.boolean().optional(),
            schemaAgency: z.string().nullable().optional(),
            sjabloon: z.string().nullable().optional(),
            minValue: z.number().nullable().optional(),
            maxValue: z.number().nullable().optional(),
        }),
        dryRun,
    },
}, respond(write(args => updateProperty(args, { askCodeListSource }))));

server.registerTool('configure_property_columns', {
    title: 'Configure eigenschap columns',
    description: 'Add metadata columns to all six eigenschappen CSV files, or remove them if empty in every file.',
    inputSchema: {
        columns: z.array(z.enum(['isOnzichtbaar', 'sjabloon', 'minValue', 'maxValue'])).min(1),
        mode: z.enum(['add', 'remove']).default('add'),
        dryRun,
    },
}, respond(write(args => configurePropertyColumns(args))));

server.registerTool('delete_property', {
    title: 'Delete an eigenschap',
    description:
        'Remove an eigenschap from <systeem>eigenschappen.csv; a composite is removed together with its parts. After ' +
        'publication it is marked withdrawn. Refused while other rows reference it. Inline selection lists that nothing ' +
        'uses afterwards are reported, and removed too with deleteUnusedLists=true. Confirm with the user before deleting.',
    inputSchema: {
        system,
        property: z.string().describe('The eigenschap to delete (code or CURIE).'),
        deleteUnusedLists: z.boolean().default(false).describe('Also delete inline lists that only this eigenschap used.'),
        dryRun,
    },
    annotations: destructive,
}, respond(write(args => deleteProperty(args))));

// ---------------------------------------------------------------------------
// Inline selection lists
// ---------------------------------------------------------------------------

server.registerTool('add_selection_list', {
    title: 'Add an inline selection list',
    description:
        'Create (or with extend=true, add entries to) a selection list inside <systeem>eigenschappen.csv, for use as ' +
        'codeList (or unit) of a property. Only use this when the user confirmed the list is NOT already published.\n' +
        'Refused for a typering (a list of kinds of the system or one of its types): add subtypes with add_type instead.\n' +
        '- kind=conceptscheme: new options defined here. Id conceptscheme:<object>_<list>, where object is the system or a type of the system. Example: conceptscheme:lozingspunt_lozingsplaats. Options get the prefix ' +
        '<systeem>-selectiemogelijkheden: (declared in config.yml and README.md if needed).\n' +
        '- kind=collection: a subset of existing published concepts (e.g. CSOR stoffen or eenheden). Id collectie:<name>; ' +
        'members are listed through the collections column.',
    inputSchema: {
        system,
        kind: z.enum(['conceptscheme', 'collection']),
        name: z.string().describe('Name in snake_case (e.g. "lozingsplaats", "lozingspunt_lozingsplaats", "verwijderingsrendement_stoffen"), or the full CURIE.'),
        prefLabel: prefLabel.optional().describe('Dutch label of the list (required unless extend=true).'),
        definition: definition.optional(),
        concepts: z.array(z.object({ code, prefLabel, definition })).default([]).describe('Options of a conceptscheme.'),
        members: z.array(z.string()).default([]).describe('Members of a collection: CURIEs or URLs of existing concepts, e.g. csor_variabele:V_2217.'),
        extend: z.boolean().default(false).describe('Add concepts/members to an existing inline list instead of creating one.'),
        dryRun,
    },
}, respond(write(args => addSelectionList(args))));

const list = z.string().describe('The inline list: CURIE (conceptscheme:… or collectie:…) or its name.');

server.registerTool('update_selection_list', {
    title: 'Edit an inline selection list',
    description:
        'Change the label/definition of an inline concept scheme or collection in <systeem>eigenschappen.csv, and/or the ' +
        'label/definition of its options. Members of a collection are published concepts and cannot be edited here. ' +
        'To add entries use add_selection_list with extend=true; to remove them use remove_list_entries.',
    inputSchema: {
        system,
        list,
        set: z.object({
            prefLabel: prefLabel.optional(),
            definition: definition.nullable().optional(),
        }).default({}),
        options: z.array(z.object({
            option: z.string().describe('Option code or CURIE.'),
            prefLabel: prefLabel.optional(),
            definition: definition.nullable().optional(),
        })).default([]),
        dryRun,
    },
}, respond(write(args => updateSelectionList(args))));

server.registerTool('remove_list_entries', {
    title: 'Remove options or members from an inline list',
    description:
        'Remove options from an inline concept scheme (withdrawn after publication) or members from an inline collection. ' +
        'Refused while an option is referenced elsewhere, or when the list would become empty (use delete_selection_list).',
    inputSchema: {
        system,
        list,
        entries: z.array(z.string()).min(1).describe('Option codes/CURIEs of a concept scheme, or member CURIEs/URLs of a collection.'),
        dryRun,
    },
    annotations: destructive,
}, respond(write(args => removeListEntries(args))));

server.registerTool('delete_selection_list', {
    title: 'Delete an inline selection list',
    description:
        'Delete an inline concept scheme (with its options) or collection (with its membership rows) from ' +
        '<systeem>eigenschappen.csv. Refused while an eigenschap still uses it as codeList or unit: update or delete that ' +
        'eigenschap first (delete_property with deleteUnusedLists=true does both). Published lists elsewhere cannot be deleted here.',
    inputSchema: { system, list, dryRun },
    annotations: destructive,
}, respond(write(args => deleteSelectionList(args))));

// ---------------------------------------------------------------------------
// Operationele gegevens: flows, steps and fields
// ---------------------------------------------------------------------------

server.registerTool('list_flows', {
    title: 'Operationele flows',
    description:
        'List reporting entries shared with the schema generator in poc/reporting-entries.json and their concept schemes in operationeel_*.csv. Also reports ' +
        'steps without a reporting entry, option lists (used and unused) and operationeel_*.csv files missing from config.yml.',
    inputSchema: {},
    annotations: readOnly,
}, respond(() => listFlows()));

server.registerTool('get_flow', {
    title: 'Een flow bekijken',
    description:
        'A reporting entry ("lucht", "grondwater") or concept scheme: a readable ' +
        '`outline` (fields in display order, controls, required/repeatable, conditions, problems) and ' +
        'the full source UI description. Show the outline to the user.',
    inputSchema: { flow: z.string().describe('Reporting entry (slug, label or scheme id), or a step id.') },
    annotations: readOnly,
}, respond(args => getFlow(args)));

const step = z.string().describe('Step: concept scheme id (conceptscheme:operationeel_lucht) or its name (operationeel_lucht or lucht).');

server.registerTool('get_step', {
    title: 'Formulier van een stap',
    description:
        'UI description of one step: its fields in display order (_ui_first/_ui_after, conditional fields after their trigger) ' +
        'with control (select, feature-picker, number with unit, date-range, group, ...), required, repeatable, hidden, ' +
        'options, units, visibleWhen, variants (related), data model mapping and reporting entry.',
    inputSchema: { step },
    annotations: readOnly,
}, respond(args => getStep(args)));

server.registerTool('get_flow_item', {
    title: 'Een stap of veld in detail',
    description: 'The CSV record (file and line), the UI description and every row that refers to a step, field or option.',
    inputSchema: { concept: z.string().describe('Id (e.g. lucht:brandstof), code or label.') },
    annotations: readOnly,
}, respond(args => getOperationalConcept(args)));

server.registerTool('validate_flows', {
    title: 'Validate operationele flows',
    description:
        'Quick check of operationeel_*.csv: conditions, parts, ordering (_ui_after siblings, ' +
        'cycles, several _ui_first), symmetric related, code lists, placeholders (http://TODO), steps without reporting entries, unused option ' +
        'lists and files missing from config.yml. Validates reporting entry declarations. This does not compile reporting schemas or prove ODS readiness.',
    inputSchema: {},
    annotations: readOnly,
}, respond(() => validateFlows()));

server.registerTool('get_reporting_preview', {
    title: 'Rapporteringsgereedheid en werkbladpreview',
    description:
        'Read-only readiness check for declared reporting entries using the actual JSON Schema and ODS compilers against current CSVs. ' +
        'Reports blocked sections with compiler errors, workbook/sheet names, flattened column order, required fields, unit choices and parent keys. ' +
        'Generates blank templates only in memory; does not certify populated round-trips or business completeness. ' +
        'Requires installed POC dependencies; rebuilds outdated compiler output without installing packages. No code lists or published snapshots are written.',
    inputSchema: {
        flow: z.string().optional().describe('Declared reporting entry slug, label or scheme ID; omit to check all entries.'),
        section: z.string().optional().describe('Source section concept ID or exact label; requires flow.'),
    },
    annotations: readOnly,
}, respond(args => getReportingPreview(args)));

const fieldSchema = {
    prefLabel: prefLabel.describe('Label shown in the form (Dutch, capital first letter).'),
    definition: z.string().describe('Help text / definition (Dutch).'),
    note: z.string().describe('Dutch validation message for this field; replaces the default error message.'),
    parent: z.string().describe('Composite field this is a part of (broaderPartitive); same step.'),
    datatype: z.enum(OPERATIONAL_DATATYPES).describe('relevantDataType: xsd:string (text), xsd:decimal/xsd:integer (number), xsd:boolean (checkbox), xsd:date, xsd:dateTime, xsd:duration, dcterms:temporal (period).'),
    relation: relation.describe('How the value maps onto the observation, e.g. qudt:numericValue, rdfs:label, rdfs:comment, sosa:hasResult, sosa:hasFeatureOfInterest, dcterms:type.'),
    codeList: codeList.describe('relevantCodeList: list to choose from (renders a select); e.g. conceptscheme:operationeel_peilmethode.'),
    unit: unit,
    relevantClass: z.string().describe('Class the field maps to: sosa:FeatureOfInterest (select the system to report on), riepr:ObservatieVerzameling (top-level report), riepr:Observatie, riepr:Resultaat, prov:Agent, ...'),
    relevantFeatureClass: z.array(z.string()).describe('relevantFeatureClass, e.g. riepr:Verbruik, riepr:Emissie, riepr:Onttrekking.'),
    relevantObservation: z.array(z.string()).describe('Observation(s) or observation collection(s) this field belongs to, independent of presentation ownership. Multiple targets share one entered value.'),
    observedProperty: z.string().describe('Published concept of the measurement (e.g. the Meetwaarde field) used as the fixed sosa:observedProperty of this Observation, never a selected CSOR variable.'),
    ultimateFeatureOfInterestSource: z.string().describe('Field selecting the feature of interest to assign to this Sampling via sosa:ultimateFeatureOfInterest.'),
    tableWorkbook: z.string().describe('_table_workbook: ODS filename, without a directory; give together with tableSheet.'),
    tableSheet: z.string().describe('_table_sheet: worksheet name, at most 31 characters; give together with tableWorkbook.'),
    tableKey: z.array(z.string()).min(1).describe('_table_key: child field concept IDs forming the business key for detail worksheets; selections are compared by URI, multiselects as sets. No new input ID.'),
    relevantRiepr: z.array(z.string()).describe('Systems to select: types (emissiepunt:emissiepunt_lucht), type schemes, riepr:<Klasse> (riepr:Installatie), or an eigenschap (value taken from the selected system).'),
    conditionPath: z.string().describe('Field that controls the visibility of this field (same step).'),
    conditionValue: z.string().describe('Value of conditionPath for which this field is shown (an option id, or true/false for a checkbox).'),
    related: z.array(z.string()).describe('Variants of the same logical field (kept symmetric automatically).'),
    kwantiteitsAspect: z.string().describe('CSOR kwantificeerbaar aspect of the value, e.g. csor_kwantificeerbaaraspect:KWA_5 (vracht), KWA_1 (massaconcentratie).'),
    drager: z.string().describe('CSOR drager of the value, e.g. csor_drager:DR_1 (water), csor_drager:DR_8 (lucht).'),
    soortWaartbepaling: z.string().describe('CSOR soort waardebepaling, usually csor_soortwaardebepaling:SWB_1 (standaard).'),
    variabele: z.string().describe('Field of the same step where the stof (CSOR variabele) of this value is selected, e.g. water:lozing-stof.'),
    minValue: z.number().describe('minValue: lower bound of a numeric value (schema.org/minValue); only with xsd:decimal or xsd:integer.'),
    maxValue: z.number().describe('maxValue: upper bound of a numeric value (schema.org/maxValue); only with xsd:decimal or xsd:integer.'),
    isVerplicht: z.boolean(),
    isMeervoudig: z.boolean().describe('May be added several times.'),
    isMultiselect: z.boolean(),
    isOnzichtbaar: z.boolean().describe('Hidden in the form (structural only).'),
    uiAfter: z.string().describe('Show directly after this sibling field (_ui_after).'),
    uiFirst: z.boolean().describe('Show first among its siblings (_ui_first).'),
};

const addFieldSchema = z.object({
    step,
    code: z.string().describe('Lowercase id part (a-z, 0-9, _ or -); the prefix follows the step.'),
    prefix: z.string().optional(),
    ...Object.fromEntries(Object.entries(fieldSchema).map(([k, v]) => [k, k === 'prefLabel' ? v : v.optional()])) as {
        [K in keyof typeof fieldSchema]: K extends 'prefLabel' ? (typeof fieldSchema)[K] : z.ZodOptional<(typeof fieldSchema)[K]>
    },
}).strict();
const flowChangesSchema = z.object({
    ...Object.fromEntries(Object.entries(fieldSchema).map(([k, v]) => [k, k === 'prefLabel' ? v.optional() : v.nullable().optional()])),
}).strict();
const flowCollectionSchema = z.object({
    name: z.string().describe('Collection name in snake_case or its full CURIE.'),
    prefLabel: prefLabel.optional().describe('Required unless extend=true.'),
    definition: definition.optional(),
    members: z.array(z.string()).min(1).describe('Published concept CURIEs or URLs; e.g. CSOR variables or units.'),
    extend: z.boolean().default(false),
}).strict();
const flowSelectionListSchema = z.object({
    name: z.string().describe('Snake_case name; becomes conceptscheme:operationeel_<name>.'),
    prefix: z.string().describe('Local prefix for the option concepts, e.g. "brandstoftype".'),
    prefLabel: prefLabel.optional().describe('Dutch label of a new selection list.'),
    definition: definition.optional().describe('Dutch definition of a new list; identify illustrative lists.'),
    concepts: z.array(z.object({ code, prefLabel, definition })).min(1).describe('Locally defined options in this list.'),
    extend: z.boolean().default(false),
}).strict();

server.registerTool('add_flow', {
    title: 'Nieuwe thematische stroom',
    description:
        'Create a new flow: src/source/operationeel_<code>.csv with its first concept scheme, a reporting entry in poc/reporting-entries.json, ' +
        'the file in config.yml (source.codelijst_csv) and the id prefix <code>: in config.yml and README.md. Then add fields with add_field.',
    inputSchema: z.object({
        code: z.string().describe('Lowercase with hyphens, e.g. "afval" or "zelfcontrole-afval"; becomes the reporting slug and field prefix.'),
        prefLabel: prefLabel.describe('Reporting entry label, e.g. "Afval".'),
        definition: definition.optional(),
        stepLabel: z.string().optional().describe('Label of the concept scheme; defaults to the reporting entry label.'),
        dryRun,
    }).strict(),
}, respond(write(args => addFlow(args))));

server.registerTool('merge_flow_files', {
    title: 'Operationele CSV-bestanden samenvoegen',
    description:
        'Move all concepts from one or more operationeel_*.csv source files into an existing target file. ' +
        'Preserves published IDs and distinct reporting entries, updates reporting-entry file paths and removes source files from config.yml. ' +
        'Preview first; real writes run csv:fix and generate_skos and roll back on failure.',
    inputSchema: z.object({
        target: z.string().regex(/^operationeel_[a-z0-9_-]+\.csv$/).describe('Existing destination file, e.g. operationeel_lucht.csv.'),
        sources: z.array(z.string().regex(/^operationeel_[a-z0-9_-]+\.csv$/)).min(1)
            .describe('Existing operational CSV files to merge into the destination.'),
        dryRun,
    }).strict(),
    annotations: destructive,
}, respond(write(args => mergeFlowFiles(args))));

server.registerTool('add_step', {
    title: 'Stap toevoegen',
    description:
        'Add a standalone step (concept scheme) to an existing flow file. This does not register a reporting entry. ' +
        'Then add its fields with add_field.',
    inputSchema: z.object({
        name: z.string().describe('snake_case, by convention operationeel_<flow>_<step>, e.g. operationeel_lucht_emissie.'),
        prefLabel: z.string().optional(),
        definition: z.string().optional(),
        file: z.string().describe('Existing operationeel_*.csv to put it in.'),
        dryRun,
    }).strict(),
}, respond(write(args => addStep(args))));

server.registerTool('add_field', {
    title: 'Veld toevoegen aan een stap',
    description:
        'Add a field (concept) to a step. Give a datatype (input), a codeList (select), relevantRiepr (system picker) or ' +
        'add parts later with parent=<this field> (group). Without uiFirst/uiAfter the field is shown last among its siblings. ' +
        'Conditions (conditionPath/conditionValue) and variants (related) are checked against the step.',
    inputSchema: z.object({
        ...addFieldSchema.shape,
        dryRun,
    }).strict(),
}, respond(write(args => addField(args))));

server.registerTool('update_flow_item', {
    title: 'Stap of veld aanpassen',
    description:
        'Change a field (any property of add_field) or a step (prefLabel, definition). ' +
        'Only the keys in `set` change; null clears. Ids cannot change. Related variants stay symmetric.',
    inputSchema: {
        id: z.string().describe('Id of the step or field.'),
        set: flowChangesSchema,
        dryRun,
    },
}, respond(write(args => updateFlowItem(args as Parameters<typeof updateFlowItem>[0]))));

server.registerTool('move_field', {
    title: 'Veld of groep verplaatsen naar een stap',
    description:
        'Move an existing operational field and all its parts to another step or parent in the same CSV, keeping every published ID. ' +
        'Repairs source ordering and appends at the destination. Refuses broken conditions, ownership, keys or dependencies. ' +
        'No fields are deleted. Preview first; real writes run generate_skos and roll back on failure.',
    inputSchema: {
        field: z.string().describe('Published field ID of the field or group to move.'),
        step,
        parent: z.string().optional().describe('Destination group; omit to move to the top level of the step.'),
        dryRun,
    },
}, respond(write(args => moveField(args))));

server.registerTool('add_flow_collection', {
    title: 'Collectie voor een veld van een flow',
    description:
        'Create (or with extend=true, add members to) a collection of published concepts in operationeel_misc.csv, e.g. ' +
        'CSOR variabelen (stoffen) or numeric units a field may select. Id collectie:<name>; members are listed through the collections ' +
        'column. Then use it as codeList, or unit for a numeric unit collection, with update_flow_item or add_field.',
    inputSchema: {
        ...flowCollectionSchema.shape,
        dryRun,
    },
}, respond(write(args => addFlowCollection(args))));

server.registerTool('add_flow_selection_list', {
    title: 'Inline selectielijst voor operationele flows',
    description:
        'Create a local concept scheme or extend an existing one in operationeel_misc.csv. Unlike add_flow_collection, these options are authored in this repo, ' +
        'not references to published concepts. For new lists the tool declares the option prefix in config.yml and README.md.',
    inputSchema: {
        ...flowSelectionListSchema.shape,
        dryRun,
    },
}, respond(write(args => addFlowSelectionList(args))));

server.registerTool('reorder_fields', {
    title: 'Volgorde van velden',
    description:
        'Set the display order of the fields at one level of a step (top level, or the parts of `parent`) by rewriting ' +
        '_ui_first/_ui_after. `order` lists every sibling exactly once. Conditional fields always render after their trigger.',
    inputSchema: {
        step,
        parent: z.string().optional().describe('Composite field whose parts to reorder; omit for the top level.'),
        order: z.array(z.string()).min(1),
        dryRun,
    },
}, respond(write(args => reorderFields(args))));

server.registerTool('apply_operational_batch', {
    title: 'Samenhangende operationele wijzigingen',
    description:
        'Stage a sequence of existing add_field, update_flow_item, move_field, reorder_fields, add_flow_collection and extend_flow_selection_list operations in an isolated source copy. ' +
        'Later operations see earlier edits. Each operation must pass its normal checks; no deletion or new flow configuration is supported. ' +
        'Dry-run returns only the final removed/resulting CSV lines. Show them and obtain approval before dryRun=false. ' +
        'Real writes use one csv:fix and one generate_skos, restoring the entire batch and generated output on failure.',
    inputSchema: {
        operations: z.array(z.discriminatedUnion('tool', [
            z.object({ tool: z.literal('add_field'), args: addFieldSchema }).strict(),
            z.object({ tool: z.literal('update_flow_item'), args: z.object({ id: z.string(), set: flowChangesSchema }).strict() }).strict(),
            z.object({ tool: z.literal('move_field'), args: z.object({ field: z.string(), step, parent: z.string().optional() }).strict() }).strict(),
            z.object({ tool: z.literal('reorder_fields'), args: z.object({ step, parent: z.string().optional(), order: z.array(z.string()).min(1) }).strict() }).strict(),
            z.object({ tool: z.literal('add_flow_collection'), args: flowCollectionSchema }).strict(),
            z.object({ tool: z.literal('extend_flow_selection_list'), args: flowSelectionListSchema.omit({ extend: true }) }).strict(),
        ])).min(1),
        dryRun,
    },
}, respond(write(args => applyOperationalBatch(args as Parameters<typeof applyOperationalBatch>[0]))));

server.registerTool('delete_field', {
    title: 'Veld verwijderen',
    description:
        'Delete a field with its parts. Refused while another row uses it (e.g. as conditionPath); the ordering of the ' +
        'remaining siblings and related variants are fixed automatically. Confirm with the user first.',
    inputSchema: { field: z.string(), dryRun },
    annotations: destructive,
}, respond(write(args => deleteField(args))));

server.registerTool('delete_step', {
    title: 'Stap verwijderen',
    description:
        'Delete a step with all its fields. Refused while other rows use it or its fields, or while it is a declared reporting entry. Confirm with the user first.',
    inputSchema: z.object({ step, dryRun }).strict(),
    annotations: destructive,
}, respond(write(args => deleteStep(args))));

await server.connect(new StdioServerTransport());
