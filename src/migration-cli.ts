#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { migrateLegacy, restoreMigration, type JournalReader, type MigrationAuthority, type MigrationBundle } from './migration.js';

const [action, ...args] = process.argv.slice(2);
if (action === 'migrate' && args.length === 4) {
  const [bundlePath, authorityPath, bridgeJournalReader, workspace] = args;
  const bundle: MigrationBundle = JSON.parse(readFileSync(bundlePath, 'utf8'));
  const authority: MigrationAuthority = JSON.parse(readFileSync(authorityPath, 'utf8'));
  const { readFusionEventBatch } = await import(pathToFileURL(resolve(bridgeJournalReader)).href);
  const read: JournalReader = (cursor, limit) => readFusionEventBatch(resolve(dirname(bundlePath), 'journal'), cursor, limit);
  const result = await migrateLegacy(resolve(workspace), bundle, authority, read);
  const { handoff: { mappings, journal }, ...receipt } = result;
  console.log(JSON.stringify({ ...receipt, journal, mappings: mappings.length }));
} else if (action === 'restore' && args.length === 3) {
  const [workspace, expectedGeneration, destination] = args;
  console.log(JSON.stringify(restoreMigration(resolve(workspace), expectedGeneration, resolve(destination))));
} else {
  console.error('Usage: migration-cli migrate <bundle.json> <authority.json> <fusion-events.mjs> <workspace>');
  console.error('       migration-cli restore <workspace> <expected-generation> <new-destination>');
  process.exitCode = 1;
}