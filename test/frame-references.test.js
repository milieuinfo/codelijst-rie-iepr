import { execFileSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('Operational mappings in publication frames', () => {
    it('keeps measurement and Sampling fields flat in JSON-LD, JSON, CSV and Parquet input', () => {
        const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
            import jsonld from 'jsonld';
            import { skosOptions } from './utils/variables.js';
            const skos = 'http://www.w3.org/2004/02/skos/core#';
            const input = {
                '@context': skosOptions.jsonldOptions.frame['@context'],
                '@graph': [
                    { '@id': 'urn:test:observation', '@type': skos + 'Concept',
                      observedProperty: 'urn:test:measurement',
                      ultimateFeatureOfInterestSource: 'urn:test:feature' },
                    { '@id': 'urn:test:measurement', '@type': skos + 'Concept', prefLabel: 'Meetwaarde' },
                    { '@id': 'urn:test:feature', '@type': skos + 'Concept', prefLabel: 'Emissie' },
                ],
            };
            const results = [];
            for (const options of [skosOptions.jsonldOptions, skosOptions.jsonOptions,
                skosOptions.csvOptions, skosOptions.parquetOptions]) {
                const framed = await jsonld.frame(input, options.frame);
                results.push((framed.graph ?? [framed]).find(node => node.id === 'urn:test:observation'));
            }
            console.log(JSON.stringify(results));
        `], { cwd: new URL('../src/', import.meta.url), encoding: 'utf8' });
        for (const record of JSON.parse(output.trim())) {
            expect(record.observedProperty).toBe('urn:test:measurement');
            expect(record.ultimateFeatureOfInterestSource).toBe('urn:test:feature');
        }
    });

    it('publishes the inferred identifier type for both status lists without retyping other concepts', () => {
        const output = execFileSync(process.execPath, ['--input-type=module', '-e', `
            import { n3_reasoning, rdf_to_jsonld } from '@milieuinfo/maven-metadata-generator-npm/src/utils/functions.js';
            import { skosOptions, skosSource } from './utils/variables.js';
            const nodes = [
                ['riepr-status:in_dienst', 'status'],
                ['aangiftestatus:gefaald', 'aangiftestatussen'],
                ['aangifte:normatief', 'aangiftetypes'],
            ].map(([_id, scheme]) => ({ _id, _type: 'skos:Concept', inScheme: 'conceptscheme:' + scheme }));
            const nt = await n3_reasoning({ '@context': skosSource.contextPrefixes, '@graph': nodes }, skosSource.rules);
            const { graph } = await rdf_to_jsonld(nt, skosOptions.jsonldOptions.frame);
            console.log(JSON.stringify(nodes.map(({ _id }) => graph.find(node => node.id === _id)._type)));
        `], { cwd: new URL('../src/', import.meta.url), encoding: 'utf8' });
        const [status, aangiftestatus, aangiftetype] = JSON.parse(output.trim().split('\n').at(-1));
        for (const types of [status, aangiftestatus]) {
            expect(types).toEqual(expect.arrayContaining(['skos:Concept', 'adms:Identifier']));
        }
        expect(aangiftetype).toEqual(['skos:Concept']);
    });
});
