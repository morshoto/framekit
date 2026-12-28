// Advisory static report comparison. It never establishes native capability.
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';

const text = value => typeof value === 'string' && value.trim().length > 0;
const list = (value, valid) => Array.isArray(value) && Array.from(value).every(valid);
const named = value => text(value?.name);

function validExtension(value) {
  const host = value?.host;
  return value?.protocolVersion === 1 && list(value.stateFields, text)
    && list(host?.interfaces, item => named(item) && list(item.readOnlyProperties, text) && list(item.selectors, text))
    && list(host.observerCallbacks, text) && list(host.mutationSelectors, text)
    && text(value.capabilities?.canonicalTimelineMode)
    && typeof value.capabilities.timelineWrite === 'boolean';
}

function validate(report) {
  const app = report?.finalCut;
  const events = report?.supportedSurfaces?.appleEvents;
  const status = report?.classification?.classification;
  const unknown = status === 'unsupported/unknown';
  const missing = unknown && ['bundleIdentifier', 'version', 'build', 'proExtensionHostVersion']
    .every(key => app?.[key] === null);
  if (report?.probeVersion !== 1 || !app || !events
      || !['unsupported/unknown', 'metadata-only', 'complete-direct-snapshot-candidate'].includes(status)
      || (!missing && !(text(app.bundleIdentifier) && text(app.version) && text(app.build)))
      || !validExtension(report.supportedSurfaces.workflowExtension)
      || !list(events.accessGroups, group => text(group?.identifier) && text(group.access))
      || !list(events.commands, command => named(command) && text(command.code))
      || !list(events.classes, item => named(item) && list(item.properties, named)
        && list(item.elements, element => text(element?.type)))
      || (missing && (events.accessGroups.length || events.commands.length || events.classes.length))) {
    throw new Error('invalid report');
  }
  return !unknown;
}

export function compareReports(baseline, current) {
  const known = [baseline, current].map(validate).every(Boolean);
  const describe = report => ({ ...report.finalCut, classification: report.classification.classification });
  return {
    baseline: describe(baseline),
    current: describe(current),
    // Array ordering and checked-in extension source also affect this indicator.
    surfaceChanged: !known ? null : JSON.stringify(baseline.supportedSurfaces) !== JSON.stringify(current.supportedSurfaces),
    canonicalCapabilityPromoted: false,
  };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  if (process.argv.length !== 4) throw new Error('usage: node compare.mjs baseline.json current.json');
  const baseline = JSON.parse(await readFile(process.argv[2], 'utf8'));
  const current = JSON.parse(await readFile(process.argv[3], 'utf8'));
  console.log(JSON.stringify(compareReports(baseline, current), null, 2));
}
