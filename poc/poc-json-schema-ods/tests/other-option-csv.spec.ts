import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { sourceSnapshot } from '../../poc-json-schema/scripts/source-snapshot.mjs';
import { compileTheme } from '../../poc-json-schema/tests/groundwater-csv-fixture.js';
import { compileTabularPlan, hash } from '../src/services/tabular-plan.js';
import { ODSGenerator } from '../src/services/ods-generator.js';
import { ODSImporter } from '../src/services/ods-importer.js';
import { generationFixture } from '../src/services/generation-fixture.js';

const load = (name: string) => JSON.parse(readFileSync(new URL(`../../poc-json-schema/examples/${name}.json`, import.meta.url), 'utf8'));
const base = 'https://data.omgeving.vlaanderen.be/id/concept/riepr/';

describe('Other selection options in ODS', () => {
  it('requires and round-trips the description for another energy form', async () => {
    const source = sourceSnapshot();
    const schema = compileTheme(JSON.parse(source), 'Energieverbruik').subSchemas.find(section => section.name === 'energie')!.schema;
    const plan = compileTabularPlan(schema, { sourceSha256: hash(source) });
    const record = {
      hasFeatureOfInterest: 'urn:demo:process:urn%3Ademo%3Ainstallatie%3A1',
      rubriek: 'urn:demo:rubriek:1',
      energievorm: base + 'operationeel-energievorm/overige',
      observedProperty: base + 'operationeel-energieverbruik/verbruik_tj',
      hasResult: { numericValue: 0, hasUnit: 'https://data.omgeving.vlaanderen.be/id/concept/csor/eenheid/E_90' },
      comment: 'Andere energie',
    };
    const options = { plan, data: { energie: [record] }, references: load('refs'), referenceContext: load('reference-context') };
    const bytes = await new ODSGenerator().generate(options);
    expect(await new ODSImporter().import(bytes, plan)).toEqual(options.data);
    await expect(new ODSGenerator().generate({ ...options, data: { energie: [{ ...record, comment: undefined }] } })).rejects.toThrow();
    const blank = await new ODSGenerator().generate({ ...options, data: undefined, validationData: options });
    expect(await new ODSImporter().import(blank, plan)).toEqual({});
  });

  it('requires and round-trips the description for another fuel type', async () => {
    const source = sourceSnapshot();
    const schema = compileTheme(JSON.parse(source), 'Lucht').subSchemas.find(section => section.name === 'brandstof')!.schema;
    const plan = compileTabularPlan(schema, { sourceSha256: hash(source) });
    const fixture = (await generationFixture(plan))!;
    const data = structuredClone(fixture.data) as { brandstof: Array<Record<string, unknown>> };
    data.brandstof[0].type = base + 'operationeel-brandstoftype/overige';
    data.brandstof[0].comment = 'Andere brandstof';
    const bytes = await new ODSGenerator().generate({ plan, ...fixture, data });
    expect(await new ODSImporter().import(bytes, plan)).toEqual(data);
    delete data.brandstof[0].comment;
    await expect(new ODSGenerator().generate({ plan, ...fixture, data })).rejects.toThrow();
  });
});
